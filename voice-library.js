/**
 * 自定义发音样本库（IndexedDB）
 * 说明：浏览器端无法训练神经网络 TTS 模型；本模块支持从音频/视频截取片段，
 * 保存为「发音包」并在学习时优先播放。
 */
const VoiceLibrary = (() => {
  const DB_NAME = 'n1-voice-db';
  const DB_VERSION = 1;
  const SETTINGS_KEY = 'n1-voice-settings';

  let dbPromise = null;
  let previewAudio = null;

  function uid() {
    return `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  }

  function openDb() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('profiles')) {
            db.createObjectStore('profiles', { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains('clips')) {
            const store = db.createObjectStore('clips', { keyPath: 'id' });
            store.createIndex('profileId', 'profileId', { unique: false });
            store.createIndex('vocabId', 'vocabId', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }

  function tx(storeName, mode = 'readonly') {
    return openDb().then(db => db.transaction(storeName, mode).objectStore(storeName));
  }

  function getSettings() {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {
        activeProfileId: null,
        preferCustom: true,
      };
    } catch {
      return { activeProfileId: null, preferCustom: true };
    }
  }

  function saveSettings(settings) {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }

  function isEnabled() {
    const s = getSettings();
    return s.preferCustom && !!s.activeProfileId;
  }

  function audioBufferToWavBlob(buffer) {
    const numChannels = buffer.numberOfChannels;
    const sampleRate = buffer.sampleRate;
    const length = buffer.length;
    const bytesPerSample = 2;
    const blockAlign = numChannels * bytesPerSample;
    const dataSize = length * blockAlign;
    const arrayBuffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(arrayBuffer);

    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bytesPerSample * 8, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);

    let offset = 44;
    for (let i = 0; i < length; i++) {
      for (let ch = 0; ch < numChannels; ch++) {
        const sample = Math.max(-1, Math.min(1, buffer.getChannelData(ch)[i]));
        view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
        offset += 2;
      }
    }
    return new Blob([arrayBuffer], { type: 'audio/wav' });
  }

  async function sliceAudioBuffer(arrayBuffer, startSec, endSec) {
    const ctx = new AudioContext();
    try {
      const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
      const sampleRate = decoded.sampleRate;
      const startSample = Math.floor(startSec * sampleRate);
      const endSample = Math.min(Math.floor(endSec * sampleRate), decoded.length);
      const length = endSample - startSample;
      if (length <= 0) throw new Error('截取时间段无效');

      const sliced = new AudioBuffer({
        numberOfChannels: decoded.numberOfChannels,
        length,
        sampleRate,
      });
      for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
        sliced.copyToChannel(decoded.getChannelData(ch).slice(startSample, endSample), ch);
      }
      return audioBufferToWavBlob(sliced);
    } finally {
      await ctx.close();
    }
  }

  async function extractFromVideo(file, startSec, endSec) {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    video.playsInline = true;
    video.preload = 'auto';
    video.src = url;

    try {
      await new Promise((resolve, reject) => {
        video.onloadedmetadata = resolve;
        video.onerror = () => reject(new Error('无法读取视频'));
      });

      const duration = endSec - startSec;
      if (duration <= 0 || endSec > video.duration + 0.05) {
        throw new Error('截取时间超出视频长度');
      }

      const audioCtx = new AudioContext();
      const source = audioCtx.createMediaElementSource(video);
      const dest = audioCtx.createMediaStreamDestination();
      const mute = audioCtx.createGain();
      mute.gain.value = 0;
      source.connect(dest);
      source.connect(mute);
      mute.connect(audioCtx.destination);

      const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
        ? 'audio/webm;codecs=opus'
        : 'audio/webm';
      const recorder = new MediaRecorder(dest.stream, { mimeType });
      const chunks = [];

      recorder.ondataavailable = (e) => {
        if (e.data.size) chunks.push(e.data);
      };

      const stopped = new Promise((resolve) => {
        recorder.onstop = resolve;
      });

      video.currentTime = startSec;
      await new Promise((resolve) => {
        video.onseeked = resolve;
      });

      recorder.start(100);
      await video.play();

      await new Promise((resolve) => {
        setTimeout(resolve, duration * 1000 + 150);
      });

      video.pause();
      if (recorder.state !== 'inactive') recorder.stop();
      await stopped;
      await audioCtx.close();

      if (!chunks.length) throw new Error('未能从视频提取音频，请换用 Chrome 或改用纯音频文件');
      return new Blob(chunks, { type: mimeType });
    } finally {
      URL.revokeObjectURL(url);
      video.remove();
    }
  }

  async function extractSegment(file, startSec, endSec) {
    const start = Math.max(0, Number(startSec) || 0);
    const end = Math.max(start + 0.1, Number(endSec) || 0);

    if (file.type.startsWith('video/')) {
      return extractFromVideo(file, start, end);
    }
    if (file.type.startsWith('audio/')) {
      return sliceAudioBuffer(await file.arrayBuffer(), start, end);
    }
    throw new Error('不支持的文件格式，请上传音频或视频');
  }

  async function listProfiles() {
    const store = await tx('profiles');
    return new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result.sort((a, b) => b.createdAt - a.createdAt));
      req.onerror = () => reject(req.error);
    });
  }

  async function createProfile(name) {
    const profile = { id: uid(), name: name.trim(), createdAt: Date.now() };
    const store = await tx('profiles', 'readwrite');
    await new Promise((resolve, reject) => {
      const req = store.put(profile);
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    const settings = getSettings();
    if (!settings.activeProfileId) {
      settings.activeProfileId = profile.id;
      saveSettings(settings);
    }
    return profile;
  }

  async function deleteProfile(id) {
    const clips = await listClips(id);
    for (const clip of clips) {
      await deleteClip(clip.id);
    }
    const store = await tx('profiles', 'readwrite');
    await new Promise((resolve, reject) => {
      const req = store.delete(id);
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    const settings = getSettings();
    if (settings.activeProfileId === id) {
      settings.activeProfileId = null;
      saveSettings(settings);
    }
  }

  async function listClips(profileId) {
    const store = await tx('clips');
    return new Promise((resolve, reject) => {
      const req = profileId ? store.index('profileId').getAll(profileId) : store.getAll();
      req.onsuccess = () => resolve(req.result.sort((a, b) => b.createdAt - a.createdAt));
      req.onerror = () => reject(req.error);
    });
  }

  async function saveClip({ profileId, label, vocabId, sourceName, startSec, endSec, blob }) {
    const clip = {
      id: uid(),
      profileId,
      label: label.trim(),
      vocabId: vocabId ? Number(vocabId) : null,
      sourceName,
      startSec,
      endSec,
      mimeType: blob.type || 'audio/wav',
      createdAt: Date.now(),
      blob,
    };
    const store = await tx('clips', 'readwrite');
    await new Promise((resolve, reject) => {
      const req = store.put(clip);
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
    return clip;
  }

  async function deleteClip(id) {
    const store = await tx('clips', 'readwrite');
    await new Promise((resolve, reject) => {
      const req = store.delete(id);
      req.onsuccess = resolve;
      req.onerror = () => reject(req.error);
    });
  }

  async function getClipForVocab(vocabId, profileId = getSettings().activeProfileId) {
    if (!profileId || !vocabId) return null;
    const clips = await listClips(profileId);
    return clips.find(c => c.vocabId === vocabId) || null;
  }

  function stopPreview() {
    if (previewAudio) {
      previewAudio.pause();
      previewAudio = null;
    }
  }

  async function playBlob(blob) {
    stopPreview();
    const url = URL.createObjectURL(blob);
    previewAudio = new Audio(url);
    previewAudio.onended = () => {
      URL.revokeObjectURL(url);
      previewAudio = null;
    };
    try {
      await previewAudio.play();
      return true;
    } catch {
      URL.revokeObjectURL(url);
      previewAudio = null;
      return false;
    }
  }

  async function playClip(clipId) {
    const store = await tx('clips');
    const clip = await new Promise((resolve, reject) => {
      const req = store.get(clipId);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    if (!clip?.blob) return false;
    return playBlob(clip.blob);
  }

  async function playForVocab(vocabId) {
    if (!isEnabled()) return false;
    const clip = await getClipForVocab(vocabId);
    if (!clip) return false;
    return playBlob(clip.blob);
  }

  async function recordFromMic(maxSeconds = 8) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm';
    const recorder = new MediaRecorder(stream, { mimeType });
    const chunks = [];

    recorder.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };

    const stopped = new Promise((resolve) => {
      recorder.onstop = () => {
        stream.getTracks().forEach(t => t.stop());
        resolve(new Blob(chunks, { type: mimeType }));
      };
    });

    recorder.start();
    await new Promise((resolve) => setTimeout(resolve, maxSeconds * 1000));
    if (recorder.state !== 'inactive') recorder.stop();
    return stopped;
  }

  return {
    getSettings,
    saveSettings,
    isEnabled,
    extractSegment,
    listProfiles,
    createProfile,
    deleteProfile,
    listClips,
    saveClip,
    deleteClip,
    getClipForVocab,
    playClip,
    playForVocab,
    playBlob,
    stopPreview,
    recordFromMic,
  };
})();
