/* 日语 N1 学习应用 — 主逻辑 */

const STORAGE_KEY = 'n1-learn-progress';

// ── 工具函数 ──

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function loadProgress() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {
      learned: [],
      streak: 0,
      lastDate: null,
      speakHistory: [],
    };
  } catch {
    return { learned: [], streak: 0, lastDate: null, speakHistory: [] };
  }
}

function saveProgress(data) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
}

function updateStreak(progress) {
  const today = new Date().toDateString();
  if (progress.lastDate === today) return progress;
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (progress.lastDate === yesterday.toDateString()) {
    progress.streak += 1;
  } else if (progress.lastDate !== today) {
    progress.streak = 1;
  }
  progress.lastDate = today;
  return progress;
}

// ── 日语 TTS（兼容 Android / 小米浏览器）──

let cachedVoices = [];
let fallbackAudio = null;

function loadVoices() {
  if (!('speechSynthesis' in window)) return;
  cachedVoices = window.speechSynthesis.getVoices();
}

function pickJapaneseVoice(voices) {
  const jaVoices = voices.filter(v => /^ja(-|$)/i.test(v.lang) && !/^zh/i.test(v.lang));
  if (!jaVoices.length) return null;

  const rules = [
    v => v.lang === 'ja-JP' && v.localService,
    v => v.lang === 'ja-JP',
    v => /google.*japan|japanese|kyoko|otoya|haruka|naoki|microsoft.*ja/i.test(v.name),
    v => v.lang.startsWith('ja'),
  ];

  for (const rule of rules) {
    const voice = jaVoices.find(rule);
    if (voice) return voice;
  }
  return jaVoices[0];
}

function showTtsToast(message) {
  let toast = document.getElementById('ttsToast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'ttsToast';
    toast.className = 'tts-toast';
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.classList.add('visible');
  clearTimeout(showTtsToast._timer);
  showTtsToast._timer = setTimeout(() => toast.classList.remove('visible'), 2800);
}

function speakViaAudioFallback(text) {
  if (fallbackAudio) {
    fallbackAudio.pause();
    fallbackAudio = null;
  }

  const url = `https://translate.googleapis.com/translate_tts?ie=UTF-8&client=gtx&tl=ja&q=${encodeURIComponent(text)}`;
  fallbackAudio = new Audio(url);
  fallbackAudio.play().catch(() => {
    showTtsToast('无法播放发音，建议使用 Chrome 浏览器打开');
  });
}

function tryWebSpeech(text) {
  return new Promise((resolve, reject) => {
    if (!('speechSynthesis' in window)) {
      reject(new Error('unsupported'));
      return;
    }

    const voices = cachedVoices.length ? cachedVoices : window.speechSynthesis.getVoices();
    window.speechSynthesis.cancel();

    const utter = new SpeechSynthesisUtterance(text);
    utter.lang = 'ja-JP';
    utter.rate = 0.9;

    const jaVoice = pickJapaneseVoice(voices);
    if (jaVoice) utter.voice = jaVoice;

    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      ok ? resolve() : reject(new Error('speech failed'));
    };

    utter.onend = () => finish(true);
    utter.onerror = () => finish(false);

    window.speechSynthesis.speak(utter);
    if (window.speechSynthesis.paused) {
      window.speechSynthesis.resume();
    }

    // 部分浏览器（如小米自带浏览器）speak 静默失败，检测是否真正开始播放
    setTimeout(() => {
      if (!settled && !window.speechSynthesis.speaking) {
        finish(false);
      }
    }, 350);
  });
}

function speakJapanese(text, reading) {
  const speakText = (reading && reading.trim()) ? reading.trim() : text;
  if (!speakText) return;

  loadVoices();
  const voices = cachedVoices.length ? cachedVoices : window.speechSynthesis.getVoices();
  if (!pickJapaneseVoice(voices)) {
    speakViaAudioFallback(speakText);
    return;
  }

  tryWebSpeech(speakText).catch(() => speakViaAudioFallback(speakText));
}

function levenshtein(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) =>
    Array.from({ length: n + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function similarityScore(spoken, target) {
  const s = spoken.replace(/\s/g, '');
  const t = target.replace(/\s/g, '');
  if (!s || !t) return 0;
  if (s === t) return 100;
  const dist = levenshtein(s, t);
  const maxLen = Math.max(s.length, t.length);
  return Math.round((1 - dist / maxLen) * 100);
}

function normalizeJapanese(text) {
  return text
    .replace(/[\s\u3000]/g, '')
    .replace(/[、。！？「」『』（）]/g, '')
    .toLowerCase();
}

// ── 状态 ──

let progress = loadProgress();
let flashQueue = shuffle(N1_VOCABULARY);
let flashIndex = 0;
let quizQueue = [];
let quizIndex = 0;
let quizScore = 0;
let typingQueue = [];
let typingIndex = 0;
let typingScore = 0;
let speakIndex = 0;
let speakMode = 'word';
let recognition = null;
let isRecording = false;

// ── DOM 引用 ──

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// ── 统计更新 ──

function refreshStats() {
  $('#statLearned').textContent = progress.learned.length;
  $('#statTotal').textContent = N1_VOCABULARY.length;
  $('#statStreak').textContent = progress.streak;
}

function markLearned(id) {
  if (!progress.learned.includes(id)) {
    progress.learned.push(id);
    progress = updateStreak(progress);
    saveProgress(progress);
    refreshStats();
  }
}

// ── Tab 切换 ──

$$('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    $$('.tab').forEach(t => t.classList.remove('active'));
    $$('.panel').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    $(`#${tab.dataset.tab}Panel`).classList.add('active');
  });
});

// ── 单词模式切换 ──

$$('.mode-switch .mode-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('.mode-switch .mode-btn').forEach(b => b.classList.remove('active'));
    $$('#vocabPanel .mode-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    $(`#${btn.dataset.mode}Mode`).classList.add('active');
    if (btn.dataset.mode === 'quiz') initQuiz();
    if (btn.dataset.mode === 'typing') initTyping();
  });
});

// ── 闪卡模式 ──

function renderFlashcard() {
  const item = flashQueue[flashIndex];
  if (!item) {
    flashQueue = shuffle(N1_VOCABULARY);
    flashIndex = 0;
    return renderFlashcard();
  }

  $('#flashWord').textContent = item.word;
  $('#flashReading').textContent = item.reading;
  $('#flashMeaning').textContent = item.meaning;
  $('#flashExample').innerHTML = `${item.example}<br><span style="color:var(--text-muted)">${item.exampleCn}</span>`;
  $('#flashProgress').textContent = `${flashIndex + 1} / ${flashQueue.length}`;
  $('#flashProgressBar').style.width = `${((flashIndex + 1) / flashQueue.length) * 100}%`;
  $('#flashcardInner').classList.remove('flipped');
}

function nextFlash(forward = true) {
  if (forward) flashIndex = (flashIndex + 1) % flashQueue.length;
  renderFlashcard();
}

$('#flashcard').addEventListener('click', (e) => {
  if (e.target.closest('.btn')) return;
  $('#flashcardInner').classList.toggle('flipped');
});

$('#btnFlip').addEventListener('click', () => {
  $('#flashcardInner').classList.toggle('flipped');
});

$('#btnEasy').addEventListener('click', () => {
  markLearned(flashQueue[flashIndex].id);
  nextFlash();
});

$('#btnHard').addEventListener('click', () => {
  const item = flashQueue.splice(flashIndex, 1)[0];
  flashQueue.push(item);
  renderFlashcard();
});

$('#btnSpeakFlash').addEventListener('click', () => {
  const item = flashQueue[flashIndex];
  speakJapanese(item.word, item.reading);
});

// ── 选择题模式 ──

function initQuiz() {
  quizQueue = shuffle(N1_VOCABULARY).slice(0, 10);
  quizIndex = 0;
  quizScore = 0;
  $('#quizScore').textContent = '得分: 0';
  renderQuiz();
}

function renderQuiz() {
  const item = quizQueue[quizIndex];
  if (!item) return;

  $('#quizWord').textContent = item.word;
  $('#quizReading').textContent = item.reading;
  $('#quizProgress').textContent = `${quizIndex + 1} / ${quizQueue.length}`;
  $('#btnNextQuiz').classList.add('hidden');

  const wrongOptions = shuffle(
    N1_VOCABULARY.filter(v => v.id !== item.id).map(v => v.meaning)
  ).slice(0, 3);

  const options = shuffle([item.meaning, ...wrongOptions]);
  const container = $('#quizOptions');
  container.innerHTML = '';

  options.forEach(meaning => {
    const btn = document.createElement('button');
    btn.className = 'quiz-option';
    btn.textContent = meaning;
    btn.addEventListener('click', () => handleQuizAnswer(btn, meaning, item.meaning, item.id));
    container.appendChild(btn);
  });
}

function handleQuizAnswer(btn, selected, correct, id) {
  $$('.quiz-option').forEach(b => {
    b.disabled = true;
    if (b.textContent === correct) b.classList.add('correct');
  });

  if (selected === correct) {
    quizScore++;
    markLearned(id);
    $('#quizScore').textContent = `得分: ${quizScore}`;
  } else {
    btn.classList.add('wrong');
  }

  $('#btnNextQuiz').classList.remove('hidden');
}

$('#btnNextQuiz').addEventListener('click', () => {
  quizIndex++;
  if (quizIndex >= quizQueue.length) {
    alert(`测验完成！得分：${quizScore} / ${quizQueue.length}`);
    initQuiz();
  } else {
    renderQuiz();
  }
});

// ── 拼写测试 ──

function initTyping() {
  typingQueue = shuffle(N1_VOCABULARY).slice(0, 10);
  typingIndex = 0;
  typingScore = 0;
  $('#typingScore').textContent = '正确: 0';
  renderTyping();
}

function renderTyping() {
  const item = typingQueue[typingIndex];
  if (!item) return;

  $('#typingMeaning').textContent = item.meaning;
  $('#typingInput').value = '';
  $('#typingFeedback').textContent = '';
  $('#typingFeedback').className = 'typing-feedback';
  $('#typingProgress').textContent = `${typingIndex + 1} / ${typingQueue.length}`;
  $('#typingInput').dataset.answer = item.word;
  $('#typingInput').dataset.reading = item.reading;
  $('#typingInput').focus();
}

function checkTyping() {
  const input = $('#typingInput');
  const answer = input.dataset.answer;
  const userVal = input.value.trim();
  const feedback = $('#typingFeedback');

  if (!userVal) return;

  if (userVal === answer) {
    feedback.textContent = '✅ 正确！';
    feedback.className = 'typing-feedback correct';
    typingScore++;
    markLearned(typingQueue[typingIndex].id);
    $('#typingScore').textContent = `正确: ${typingScore}`;
    setTimeout(() => {
      typingIndex++;
      if (typingIndex >= typingQueue.length) {
        alert(`拼写测试完成！正确：${typingScore} / ${typingQueue.length}`);
        initTyping();
      } else {
        renderTyping();
      }
    }, 800);
  } else {
    feedback.textContent = `❌ 正确答案：${answer}（${input.dataset.reading}）`;
    feedback.className = 'typing-feedback wrong';
  }
}

$('#btnTypingCheck').addEventListener('click', checkTyping);
$('#typingInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') checkTyping();
});

$('#btnTypingHint').addEventListener('click', () => {
  const reading = $('#typingInput').dataset.reading;
  $('#typingFeedback').textContent = `💡 读音：${reading}`;
  $('#typingFeedback').className = 'typing-feedback';
});

// ── 口语练习 ──

function getSpeakItem() {
  return N1_VOCABULARY[speakIndex % N1_VOCABULARY.length];
}

function renderSpeaking() {
  const item = getSpeakItem();
  const target = speakMode === 'word' ? item.word : item.example;

  $('#speakLabel').textContent = speakMode === 'word' ? '请朗读：' : '请朗读例句：';
  $('#speakTarget').textContent = target;
  $('#speakReading').textContent = speakMode === 'word' ? item.reading : '';
  $('#speakMeaning').textContent = item.meaning;
  $('#speakResult').classList.add('hidden');
  $('#micStatus').textContent = '点击麦克风开始朗读';
}

$$('.speaking-mode-switch .mode-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('.speaking-mode-switch .mode-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    speakMode = btn.dataset.speakMode;
    renderSpeaking();
  });
});

$('#btnNextSpeak').addEventListener('click', () => {
  speakIndex = (speakIndex + 1) % N1_VOCABULARY.length;
  renderSpeaking();
});

$('#btnListenModel').addEventListener('click', () => {
  const item = getSpeakItem();
  if (speakMode === 'word') {
    speakJapanese(item.word, item.reading);
  } else {
    speakViaAudioFallback(item.example);
  }
});

function initSpeechRecognition() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    $('#micStatus').textContent = '⚠️ 当前浏览器不支持语音识别，请使用 Chrome 或 Edge';
    $('#micBtn').disabled = true;
    return;
  }

  recognition = new SpeechRecognition();
  recognition.lang = 'ja-JP';
  recognition.interimResults = false;
  recognition.maxAlternatives = 3;

  recognition.onstart = () => {
    isRecording = true;
    $('#micBtn').classList.add('recording');
    $('#micStatus').textContent = '🎙️ 正在聆听，请朗读...';
  };

  recognition.onend = () => {
    isRecording = false;
    $('#micBtn').classList.remove('recording');
    if ($('#micStatus').textContent.includes('聆听')) {
      $('#micStatus').textContent = '未检测到语音，请再试一次';
    }
  };

  recognition.onerror = (e) => {
    isRecording = false;
    $('#micBtn').classList.remove('recording');
    const messages = {
      'not-allowed': '请允许麦克风权限',
      'no-speech': '未检测到语音，请再试',
      'network': '网络错误，请检查连接',
    };
    $('#micStatus').textContent = messages[e.error] || `识别错误：${e.error}`;
  };

  recognition.onresult = (e) => {
    const transcript = e.results[0][0].transcript;
    const item = getSpeakItem();
    const target = speakMode === 'word' ? item.word : item.example;
    evaluateSpeech(transcript, target, item);
  };
}

function evaluateSpeech(transcript, target, item) {
  const normalizedSpoken = normalizeJapanese(transcript);
  const normalizedTarget = normalizeJapanese(target);
  const score = similarityScore(normalizedSpoken, normalizedTarget);

  let badge, badgeClass, tip;
  if (score >= 85) {
    badge = '优秀';
    badgeClass = 'excellent';
    tip = '发音很棒！继续保持。';
    markLearned(item.id);
  } else if (score >= 60) {
    badge = '良好';
    badgeClass = 'good';
    tip = '基本正确，注意语调与长音。';
  } else {
    badge = '需加强';
    badgeClass = 'needs-work';
    tip = '建议先听标准发音，模仿后再试。';
  }

  $('#resultBadge').textContent = badge;
  $('#resultBadge').className = `result-badge ${badgeClass}`;
  $('#resultScore').textContent = `${score}%`;
  $('#resultTranscript').textContent = transcript;
  $('#resultTarget').textContent = target;
  $('#resultTip').textContent = tip;
  $('#speakResult').classList.remove('hidden');
  $('#micStatus').textContent = '识别完成';

  progress = updateStreak(progress);
  progress.speakHistory.unshift({
    word: item.word,
    score,
    time: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
  });
  progress.speakHistory = progress.speakHistory.slice(0, 20);
  saveProgress(progress);
  refreshStats();
  renderSpeakHistory();
}

function renderSpeakHistory() {
  const list = $('#speakHistory');
  if (!progress.speakHistory.length) {
    list.innerHTML = '<li class="history-empty">还没有练习记录，开始朗读吧！</li>';
    return;
  }

  list.innerHTML = progress.speakHistory.map(h => `
    <li class="history-item">
      <span class="word">${h.word}</span>
      <span class="${h.score >= 85 ? 'score-good' : 'score-ok'}">${h.score}% · ${h.time}</span>
    </li>
  `).join('');
}

$('#micBtn').addEventListener('click', () => {
  if (!recognition) {
    initSpeechRecognition();
    if (!recognition) return;
  }
  if (isRecording) {
    recognition.stop();
  } else {
    $('#speakResult').classList.add('hidden');
    try {
      recognition.start();
    } catch {
      recognition.stop();
      setTimeout(() => recognition.start(), 200);
    }
  }
});

// ── 初始化 ──

if ('speechSynthesis' in window) {
  loadVoices();
  window.speechSynthesis.onvoiceschanged = loadVoices;
  window.speechSynthesis.getVoices();
}

refreshStats();
renderFlashcard();
renderSpeaking();
renderSpeakHistory();
initSpeechRecognition();
