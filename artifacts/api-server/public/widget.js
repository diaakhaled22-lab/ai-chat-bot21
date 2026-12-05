(function () {
  "use strict";

  var currentScript = document.currentScript;
  var widgetKey = currentScript ? currentScript.getAttribute("data-key") : null;

  if (!widgetKey) {
    console.warn("[ChatWidget] No data-key attribute found on script tag.");
    return;
  }

  var scriptSrc = currentScript ? currentScript.src : "";
  var apiBase = scriptSrc.replace(/\/widget\.js.*$/, "");

  var SESSION_KEY = "chatwidget_session_" + widgetKey;
  var SESSION_TOKEN_KEY = "chatwidget_token_" + widgetKey;
  var sessionId = localStorage.getItem(SESSION_KEY);
  var sessionToken = localStorage.getItem(SESSION_TOKEN_KEY) || null;
  if (!/^ws_[a-f0-9]{64}$/i.test(sessionId || "")) {
    if (!window.crypto || typeof window.crypto.getRandomValues !== "function") {
      console.error("[ChatWidget] Secure random generation is unavailable; refusing to create a predictable session.");
      return;
    }
    var sessionBytes = new Uint8Array(32);
    window.crypto.getRandomValues(sessionBytes);
    sessionId = "ws_" + Array.prototype.map.call(sessionBytes, function (byte) {
      return byte.toString(16).padStart(2, "0");
    }).join("");
    localStorage.setItem(SESSION_KEY, sessionId);
  }

  var MESSAGE_HISTORY_KEY = "chatwidget_messages_" + widgetKey + "_" + sessionId;
  var messages = [];
  var isOpen = false;
  var isLoading = false;
  var companyName = "Chat Support";
  var canStoreMessages = true;

  function restoreMessages() {
    try {
      var savedMessages = JSON.parse(sessionStorage.getItem(MESSAGE_HISTORY_KEY) || "[]");
      if (!Array.isArray(savedMessages)) return;
      savedMessages.slice(-100).forEach(function (message) {
        if (!message || (message.role !== "bot" && message.role !== "user") || typeof message.text !== "string") {
          return;
        }
        messages.push({
          role: message.role,
          text: message.text,
          chatLogId: typeof message.chatLogId === "string" ? message.chatLogId : null,
          feedback: message.feedback === "up" || message.feedback === "down" ? message.feedback : null,
        });
      });
    } catch (error) {
      canStoreMessages = false;
      console.warn("[ChatWidget] Could not restore this tab's chat history.", error);
    }
  }

  function saveMessages() {
    if (!canStoreMessages) return;
    try {
      sessionStorage.setItem(MESSAGE_HISTORY_KEY, JSON.stringify(messages.slice(-100)));
    } catch (error) {
      canStoreMessages = false;
      console.warn("[ChatWidget] Could not save this tab's chat history.", error);
    }
  }

  restoreMessages();

  var SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition;
  var speechSynth = window.speechSynthesis;
  var recognizer = null;
  var isRecording = false;
  var VOICE_LANG_KEY = "chatwidget_voice_lang_" + widgetKey;
  var voiceLang = localStorage.getItem(VOICE_LANG_KEY) || null;
  var SPEAK_KEY = "chatwidget_autospeak_" + widgetKey;
  var autoSpeak = localStorage.getItem(SPEAK_KEY) === "1";
  var FAB_POSITION_KEY = "chatwidget_fab_position_" + widgetKey;
  var PANEL_SIZE_KEY = "chatwidget_panel_size_" + widgetKey;
  var panelWidth = 340;
  var panelHeight = 490;
  var isResizingPanel = false;
  var panelResizeStartX = 0;
  var panelResizeStartY = 0;
  var panelResizeStartWidth = 0;
  var panelResizeStartHeight = 0;
  var DEFAULT_FAB_POSITION = { x: 96, y: 92 };
  var fabPositionX = DEFAULT_FAB_POSITION.x;
  var fabPositionY = DEFAULT_FAB_POSITION.y;
  var hasStoredFabPosition = false;
  var isDraggingFab = false;
  var fabWasMoved = false;
  var fabPointerStartX = 0;
  var fabPointerStartY = 0;

  try {
    var storedPanelSize = JSON.parse(localStorage.getItem(PANEL_SIZE_KEY) || "null");
    if (
      storedPanelSize &&
      Number.isFinite(storedPanelSize.width) &&
      Number.isFinite(storedPanelSize.height)
    ) {
      panelWidth = Math.min(1000, Math.max(220, storedPanelSize.width));
      panelHeight = Math.min(1000, Math.max(300, storedPanelSize.height));
    }
  } catch (e) {}

  try {
    var storedFabPosition = JSON.parse(localStorage.getItem(FAB_POSITION_KEY) || "null");
    if (
      storedFabPosition &&
      Number.isFinite(storedFabPosition.x) &&
      Number.isFinite(storedFabPosition.y)
    ) {
      fabPositionX = Math.min(96, Math.max(4, storedFabPosition.x));
      fabPositionY = Math.min(96, Math.max(4, storedFabPosition.y));
      hasStoredFabPosition = true;
    }
  } catch (e) {}

  function isArabicText(text) {
    return /[\u0600-\u06FF]/.test(text);
  }

  function speak(text) {
    if (!speechSynth || !text) return;
    try {
      speechSynth.cancel();
      var utter = new SpeechSynthesisUtterance(text);
      var arabic = isArabicText(text);
      utter.lang = arabic ? "ar-SA" : "en-US";
      var voices = speechSynth.getVoices();
      var match = voices.find(function (v) { return v.lang && v.lang.toLowerCase().indexOf(arabic ? "ar" : "en") === 0; });
      if (match) utter.voice = match;
      speechSynth.speak(utter);
    } catch (e) {}
  }

  function createStyles() {
    var style = document.createElement("style");
    style.textContent = [
      "#cw-container{position:fixed;left:96%;top:92%;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;transform:translate(-50%,-50%);width:48px;height:48px}",
      "#cw-btn{position:relative;isolation:isolate;width:48px;height:48px;border-radius:50%;background:transparent;border:none;cursor:grab;touch-action:none;box-shadow:0 6px 18px rgba(124,58,237,.5),inset 0 1px 1px rgba(255,255,255,.18);display:flex;align-items:center;justify-content:center;transition:transform .2s,box-shadow .2s;outline:none}",
      "#cw-btn:before{content:\"\";position:absolute;inset:-4px;border-radius:50%;background:conic-gradient(#ff4d6d,#ffc857,#41d6a3,#38bdf8,#9b5cff,#ff4d6d);z-index:-1;pointer-events:none;animation:cw-ring-spin 2.8s linear infinite}",
      "#cw-btn:after{content:\"\";position:absolute;inset:0;border-radius:50%;background:linear-gradient(145deg,#3b82f6 0%,#2563eb 100%);z-index:0;pointer-events:none}",
      "#cw-btn.cw-dragging{cursor:grabbing;box-shadow:0 8px 24px rgba(124,58,237,.65),inset 0 1px 1px rgba(255,255,255,.18)}",
      "#cw-btn:hover{transform:scale(1.08);box-shadow:0 8px 22px rgba(124,58,237,.6),inset 0 1px 1px rgba(255,255,255,.18)}",
      "#cw-btn svg{position:relative;z-index:1;width:22px;height:22px;fill:white;stroke:none;}",
      "#cw-logo{position:relative;z-index:1;width:34px;height:34px;object-fit:contain;border-radius:50%;pointer-events:none}",
      "#cw-badge{position:absolute;top:-2px;right:-2px;width:12px;height:12px;border-radius:50%;background:#22c55e;border:2px solid white;display:none}",
      "#cw-panel{position:absolute;bottom:56px;right:0;width:340px;height:490px;min-width:220px;min-height:320px;max-width:calc(100vw - 32px);max-height:calc(100vh - 64px);box-sizing:border-box;background:#fff;border-radius:14px;box-shadow:0 16px 48px rgba(0,0,0,.16);display:none;flex-direction:column;overflow:hidden;border:1px solid rgba(0,0,0,.08)}",
      "#cw-container.cw-panel-left #cw-panel{left:0;right:auto}",
      "#cw-container.cw-panel-center #cw-panel{left:50%;right:auto;transform:translateX(-50%)}",
      "#cw-container.cw-panel-right #cw-panel{left:auto;right:0}",
      "#cw-container.cw-panel-top #cw-panel{top:56px;bottom:auto}",
      "#cw-panel.open{display:flex}",
      "#cw-header{background:#7c3aed;padding:12px 14px;color:white;display:flex;align-items:center;justify-content:space-between}",
      "#cw-header-info{display:flex;align-items:center;gap:8px}",
      "#cw-avatar{width:30px;height:30px;border-radius:50%;background:rgba(255,255,255,.2);display:flex;align-items:center;justify-content:center;font-size:15px}",
      "#cw-title{font-weight:600;font-size:13px}",
      "#cw-subtitle{font-size:10px;opacity:.85;margin-top:1px}",
      "#cw-close{background:rgba(255,255,255,.15);border:none;cursor:pointer;color:white;border-radius:6px;width:24px;height:24px;display:flex;align-items:center;justify-content:center;font-size:15px;line-height:1;transition:background .15s}",
      "#cw-close:hover{background:rgba(255,255,255,.28)}",
      "#cw-messages{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:8px;background:#f8f9fb;min-height:120px}",
      "#cw-messages::-webkit-scrollbar{width:4px}#cw-messages::-webkit-scrollbar-thumb{background:#d1d5db;border-radius:2px}",
      ".cw-msg{max-width:82%;padding:8px 12px;border-radius:12px;font-size:13px;line-height:1.55;white-space:pre-wrap;word-break:break-word;animation:cwfadein .2s ease}",
      ".cw-msg.bot{background:#fff;border:1px solid #e5e7eb;border-bottom-left-radius:3px;color:#1f2937;align-self:flex-start;width:fit-content;max-width:100%}",
      ".cw-msg.user{background:#7c3aed;color:white;border-bottom-right-radius:3px;align-self:flex-end;width:fit-content;max-width:85%}",
      ".cw-typing{display:flex;align-items:center;gap:4px;padding:8px 12px}",
      ".cw-dot{width:6px;height:6px;border-radius:50%;background:#9ca3af;animation:cwbounce 1.2s infinite}",
      ".cw-dot:nth-child(2){animation-delay:.2s}.cw-dot:nth-child(3){animation-delay:.4s}",
      "#cw-footer{padding:8px 10px;background:#fff;border-top:1px solid #f0f0f0;display:flex;align-items:center;gap:6px}",
      "#cw-input{flex:1;border:1.5px solid #e5e7eb;border-radius:8px;padding:7px 10px;font-size:13px;outline:none;resize:none;font-family:inherit;line-height:1.4;max-height:75px;overflow-y:auto;transition:border-color .15s}",
      "#cw-input:focus{border-color:#7c3aed}",
      "#cw-send{width:32px;height:32px;border-radius:8px;background:#7c3aed;border:none;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:opacity .15s;flex-shrink:0}",
      "#cw-send:disabled{opacity:.4;cursor:not-allowed}",
      "#cw-send svg{width:15px;height:15px;fill:white}",
      "#cw-mic{width:32px;height:32px;border-radius:8px;background:#f3f4f6;border:1.5px solid #e5e7eb;cursor:pointer;display:flex;align-items:center;justify-content:center;transition:background .15s,border-color .15s;flex-shrink:0}",
      "#cw-mic:hover{border-color:#7c3aed}",
      "#cw-mic.recording{background:#ef4444;border-color:#ef4444;animation:cwpulse 1s infinite}",
      "#cw-mic svg{width:14px;height:14px;fill:#4b5563}",
      "#cw-mic.recording svg{fill:white}",
      "#cw-mic.unsupported{display:none}",
      "@keyframes cwpulse{0%,100%{box-shadow:0 0 0 0 rgba(239,68,68,.5)}50%{box-shadow:0 0 0 6px rgba(239,68,68,0)}}",
      "#cw-toolbar{display:flex;align-items:center;justify-content:flex-end;gap:6px;padding:6px 12px 0;background:#fff}",
      "#cw-lang-toggle{display:flex;border:1px solid #e5e7eb;border-radius:7px;overflow:hidden;font-size:10.5px}",
      "#cw-lang-toggle button{border:none;background:#fff;color:#6b7280;padding:3px 8px;cursor:pointer;font-family:inherit}",
      "#cw-lang-toggle button.active{background:#7c3aed;color:#fff}",
      "#cw-speak-toggle{border:1px solid #e5e7eb;border-radius:7px;background:#fff;cursor:pointer;width:24px;height:24px;display:flex;align-items:center;justify-content:center;font-size:12px;color:#6b7280}",
      "#cw-resize{position:absolute;right:2px;bottom:2px;z-index:2;width:24px;height:24px;padding:0;border:0;border-radius:0 0 12px 0;background:rgba(255,255,255,.92);color:#6b7280;display:flex;align-items:center;justify-content:center;cursor:nwse-resize;touch-action:none;user-select:none}",
      "#cw-resize:hover{color:#7c3aed;background:#f5f3ff}",
      "#cw-resize svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round}",
      "#cw-container.cw-panel-right #cw-resize{left:2px;right:auto;border-radius:0 0 0 12px;transform:scaleX(-1);cursor:nesw-resize}",
      "#cw-speak-toggle.active{background:#f5f3ff;border-color:#7c3aed;color:#7c3aed}",
      ".cw-msg-row{display:flex;align-items:flex-end;gap:6px;max-width:80%}",
      ".cw-msg-row.user{align-self:stretch;flex-direction:row-reverse;max-width:100%}",
      ".cw-msg-row.bot{align-self:stretch;flex-direction:column;align-items:flex-start;max-width:100%}",
      ".cw-msg-row.bot.cw-rtl{align-self:stretch;flex-direction:column;align-items:flex-end}",
      ".cw-msg.bot.cw-rtl{border-bottom-left-radius:12px;border-bottom-right-radius:3px;text-align:right}",
      ".cw-msg-row.user.cw-rtl{align-self:stretch;flex-direction:row}",
      ".cw-msg.user.cw-rtl{border-bottom-right-radius:12px;border-bottom-left-radius:3px;text-align:right}",
      ".cw-speak-btn{flex-shrink:0;width:22px;height:22px;border-radius:50%;border:1px solid #e5e7eb;background:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;font-size:11px;color:#6b7280;opacity:.7}",
      ".cw-speak-btn:hover{opacity:1}",
      "#cw-powered{text-align:center;padding:5px 0 8px;font-size:10px;color:#9ca3af}",
      "@keyframes cwfadein{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}",
      "@keyframes cw-ring-spin{to{transform:rotate(360deg)}}",
      "@keyframes cwbounce{0%,60%,100%{transform:translateY(0)}30%{transform:translateY(-5px)}}",
      "@media(prefers-reduced-motion:reduce){#cw-btn:before{animation:none}}",
    ].join("");
    document.head.appendChild(style);
  }

  function applyFabPosition() {
    var container = document.getElementById("cw-container");
    if (!container) return;

    container.style.left = fabPositionX + "%";
    container.style.top = fabPositionY + "%";
    container.classList.remove(
      "cw-panel-left",
      "cw-panel-center",
      "cw-panel-right",
      "cw-panel-top",
    );
    container.classList.add(
      fabPositionX < 34
        ? "cw-panel-left"
        : fabPositionX > 66
          ? "cw-panel-right"
          : "cw-panel-center",
    );
    container.classList.add(fabPositionY < 50 ? "cw-panel-top" : "cw-panel-bottom");
    applyPanelSize();
  }

  function getPanelMaxWidth(container) {
    var viewportWidth = Math.max(window.innerWidth, 1);
    var anchorX = viewportWidth * (fabPositionX / 100);
    var availableWidth;
    if (container.classList.contains("cw-panel-left")) {
      availableWidth = viewportWidth - anchorX + 16;
    } else if (container.classList.contains("cw-panel-center")) {
      availableWidth = Math.min(anchorX - 8, viewportWidth - anchorX - 8) * 2;
    } else {
      availableWidth = anchorX + 16;
    }
    return Math.max(220, Math.floor(availableWidth));
  }

  function getPanelMaxHeight(container) {
    var viewportHeight = Math.max(window.innerHeight, 1);
    var anchorY = viewportHeight * (fabPositionY / 100);
    var availableHeight = container.classList.contains("cw-panel-top")
      ? viewportHeight - anchorY - 40
      : anchorY - 40;
    return Math.max(300, Math.floor(availableHeight));
  }

  function applyPanelSize() {
    var panel = document.getElementById("cw-panel");
    var container = document.getElementById("cw-container");
    if (!panel || !container) return;

    var maxWidth = getPanelMaxWidth(container);
    var maxHeight = getPanelMaxHeight(container);
    panelWidth = Math.min(maxWidth, Math.max(Math.min(260, maxWidth), panelWidth));
    panelHeight = Math.min(maxHeight, Math.max(Math.min(320, maxHeight), panelHeight));
    panel.style.width = panelWidth + "px";
    panel.style.height = panelHeight + "px";
    panel.style.maxWidth = maxWidth + "px";
    panel.style.maxHeight = maxHeight + "px";
  }

  function startPanelResize(event) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    var panel = document.getElementById("cw-panel");
    if (!panel) return;

    event.preventDefault();
    isResizingPanel = true;
    panelResizeStartX = event.clientX;
    panelResizeStartY = event.clientY;
    panelResizeStartWidth = panel.getBoundingClientRect().width;
    panelResizeStartHeight = panel.getBoundingClientRect().height;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch (e) {}
  }

  function movePanelResize(event) {
    if (!isResizingPanel) return;
    var container = document.getElementById("cw-container");
    if (!container) return;

    var deltaX = event.clientX - panelResizeStartX;
    var deltaY = event.clientY - panelResizeStartY;
    if (container.classList.contains("cw-panel-right")) {
      panelWidth = panelResizeStartWidth - deltaX;
    } else if (container.classList.contains("cw-panel-center")) {
      panelWidth = panelResizeStartWidth + deltaX * 2;
    } else {
      panelWidth = panelResizeStartWidth + deltaX;
    }
    panelHeight = panelResizeStartHeight + (
      container.classList.contains("cw-panel-top") ? deltaY : -deltaY
    );
    applyPanelSize();
  }

  function resizePanelByKeyboard(event) {
    var container = document.getElementById("cw-container");
    if (!container) return;

    var step = event.shiftKey ? 40 : 16;
    var deltaX = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0;
    var deltaY = event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0;
    if (!deltaX && !deltaY) return;
    event.preventDefault();

    if (container.classList.contains("cw-panel-right")) {
      panelWidth -= deltaX;
    } else if (container.classList.contains("cw-panel-center")) {
      panelWidth += deltaX * 2;
    } else {
      panelWidth += deltaX;
    }
    panelHeight += container.classList.contains("cw-panel-top") ? deltaY : -deltaY;
    applyPanelSize();
    localStorage.setItem(
      PANEL_SIZE_KEY,
      JSON.stringify({ width: panelWidth, height: panelHeight }),
    );
  }

  function finishPanelResize(event) {
    if (!isResizingPanel) return;
    isResizingPanel = false;
    try {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch (e) {}
    localStorage.setItem(
      PANEL_SIZE_KEY,
      JSON.stringify({ width: panelWidth, height: panelHeight }),
    );
  }

  function saveFabPosition() {
    try {
      localStorage.setItem(
        FAB_POSITION_KEY,
        JSON.stringify({ x: fabPositionX, y: fabPositionY }),
      );
    } catch (e) {}
  }

  function updateFabPosition(clientX, clientY) {
    var viewportWidth = Math.max(window.innerWidth, 1);
    var viewportHeight = Math.max(window.innerHeight, 1);
    fabPositionX = Math.min(96, Math.max(4, Math.round((clientX / viewportWidth) * 100)));
    fabPositionY = Math.min(96, Math.max(4, Math.round((clientY / viewportHeight) * 100)));
    applyFabPosition();
  }

  function startFabDrag(event) {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    var btn = event.currentTarget;
    event.preventDefault();
    fabPointerStartX = event.clientX;
    fabPointerStartY = event.clientY;
    fabWasMoved = false;
    isDraggingFab = true;
    btn.classList.add("cw-dragging");
    try {
      btn.setPointerCapture(event.pointerId);
    } catch (e) {}
  }

  function moveFabDrag(event) {
    if (!isDraggingFab) return;
    if (
      Math.abs(event.clientX - fabPointerStartX) > 4 ||
      Math.abs(event.clientY - fabPointerStartY) > 4
    ) {
      fabWasMoved = true;
    }
    if (fabWasMoved) {
      event.preventDefault();
      updateFabPosition(event.clientX, event.clientY);
    }
  }

  function finishFabDrag(event) {
    if (!isDraggingFab) return;
    var btn = event.currentTarget;
    isDraggingFab = false;
    btn.classList.remove("cw-dragging");
    try {
      if (btn.hasPointerCapture(event.pointerId)) btn.releasePointerCapture(event.pointerId);
    } catch (e) {}
    if (fabWasMoved) saveFabPosition();
  }

  function createHTML() {
    var container = document.createElement("div");
    container.id = "cw-container";
    container.innerHTML = [
      '<div id="cw-panel">',
        '<div id="cw-header">',
          '<div id="cw-header-info">',
            '<div id="cw-avatar">🤖</div>',
            '<div><div id="cw-title">' + escHtml(companyName) + '</div><div id="cw-subtitle">Online · Typically replies instantly</div></div>',
          '</div>',
          '<button id="cw-close" aria-label="Close chat">×</button>',
        '</div>',
        '<div id="cw-toolbar">',
          '<button id="cw-speak-toggle" aria-label="Toggle voice replies" title="Read replies aloud">🔊</button>',
          '<div id="cw-lang-toggle" role="group" aria-label="Voice language">',
            '<button id="cw-lang-en" type="button">EN</button>',
            '<button id="cw-lang-ar" type="button">AR</button>',
          '</div>',
        '</div>',
        '<div id="cw-messages"></div>',
        '<div id="cw-footer">',
          '<button id="cw-mic" aria-label="Record voice message" title="Speak your message">',
            '<svg viewBox="0 0 24 24"><path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm5-3a5 5 0 0 1-10 0H5a7 7 0 0 0 6 6.92V21h2v-3.08A7 7 0 0 0 19 11h-2z"/></svg>',
          '</button>',
          '<textarea id="cw-input" rows="1" placeholder="Type a message..." aria-label="Chat message"></textarea>',
          '<button id="cw-send" aria-label="Send">',
            '<svg viewBox="0 0 24 24"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z"/></svg>',
          '</button>',
        '</div>',
        '<div id="cw-powered">Powered by ChatBot Platform</div>',
        '<button id="cw-resize" type="button" aria-label="Resize chat window" aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight" title="Drag to resize; use arrow keys">',
          '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19L19 5M10 19L19 10M15 19L19 15"/></svg>',
        '</button>',
      '</div>',
      '<button id="cw-btn" aria-label="Open chat. Drag to move the chat button." title="Drag to move chat button">',
        '<div id="cw-badge"></div>',
        '<img id="cw-logo" src="' + apiBase + '/chat-widget-logo.png" alt="">',
      '</button>',
    ].join("");
    document.body.appendChild(container);
  }

  function escHtml(s) {
    if (s == null) return "";
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#x27;");
  }

  function scrollBottom() {
    var el = document.getElementById("cw-messages");
    if (el) el.scrollTop = el.scrollHeight;
  }

  function addMessage(role, text) {
    messages.push({ role: role, text: text });
    renderMessages();
  }

  function showTyping() {
    var el = document.getElementById("cw-messages");
    var existing = document.getElementById("cw-typing-indicator");
    if (existing || !el) return;
    var div = document.createElement("div");
    div.id = "cw-typing-indicator";
    div.className = "cw-msg bot cw-typing";
    div.innerHTML = '<span class="cw-dot"></span><span class="cw-dot"></span><span class="cw-dot"></span>';
    el.appendChild(div);
    scrollBottom();
  }

  function hideTyping() {
    var el = document.getElementById("cw-typing-indicator");
    if (el) el.remove();
  }

  function cleanMarkdownStars(text) {
    if (!text) return "";
    return text
      .replace(/\r\n?/g, "\n")
      .replace(/^(\s*)[\*]\s+/gm, "$1• ")
      .replace(/^(\s*)[-+]\s+/gm, "$1• ")
      .replace(/\*\*(.*?)\*\*/g, "$1")
      .replace(/\*{1,3}/g, "")
      .replace(/[ \t]+([؟!\?.,،:])/g, "$1")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/[ \t]*•[ \t]*/g, "\n• ")
      .replace(/^\n+/, "")
      .trim();
  }

  function renderMessages() {
    var el = document.getElementById("cw-messages");
    if (!el) return;
    el.innerHTML = "";
    messages.forEach(function (m) {
      var rtl = isArabicText(m.text);
      var row = document.createElement("div");
      row.className = "cw-msg-row " + m.role + (rtl ? " cw-rtl" : "");

      var bubble = document.createElement("div");
      bubble.className = "cw-msg " + m.role + (rtl ? " cw-rtl" : "");
      bubble.textContent = cleanMarkdownStars(m.text);
      if (rtl) bubble.setAttribute("dir", "rtl");
      row.appendChild(bubble);

      if (m.role === "bot") {
        var actionsRow = document.createElement("div");
        actionsRow.style.cssText = "display:flex;align-items:center;gap:6px;margin-top:4px;";
        if (speechSynth) {
          var speakBtn = document.createElement("button");
          speakBtn.className = "cw-speak-btn";
          speakBtn.setAttribute("aria-label", "Play voice reply");
          speakBtn.textContent = "🔊";
          speakBtn.addEventListener("click", function () { speak(m.text); });
          actionsRow.appendChild(speakBtn);
        }
        if (m.chatLogId) {
          ["up", "down"].forEach(function (val) {
            var fbBtn = document.createElement("button");
            fbBtn.type = "button";
            fbBtn.setAttribute("aria-label", val === "up" ? "Helpful" : "Not helpful");
            fbBtn.textContent = val === "up" ? "👍" : "👎";
            var isSelected = m.feedback === val;
            fbBtn.style.cssText =
              "border:1px solid " + (isSelected ? "#2563eb" : "rgba(148,163,184,0.35)") +
              ";background:" + (isSelected ? "rgba(37,99,235,0.14)" : "transparent") +
              ";border-radius:999px;padding:2px 7px;font-size:11px;cursor:pointer;line-height:1.4;opacity:" +
              (m.feedback && !isSelected ? "0.45" : "0.9") + ";transition:all .15s;";
            fbBtn.addEventListener("click", function () {
              m.feedback = val;
              renderMessages();
              fetch(apiBase + "/widget/" + encodeURIComponent(widgetKey) + "/feedback", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ chatLogId: m.chatLogId, sessionId: sessionId, feedback: val }),
              }).catch(function () {});
            });
            actionsRow.appendChild(fbBtn);
          });
        }
        if (actionsRow.children.length > 0) {
          row.appendChild(actionsRow);
        }
      }

      el.appendChild(row);
    });
    scrollBottom();
    saveMessages();
  }

  function renderOpenState() {
    var panel = document.getElementById("cw-panel");
    var badge = document.getElementById("cw-badge");
    if (!panel) return;
    if (isOpen) {
      panel.classList.add("open");
      badge.style.display = "none";
      if (messages.length === 0) {
        addMessage("bot", "👋 أهلًا! كيف يمكنني مساعدتك اليوم؟");
      } else {
        renderMessages();
      }
      setTimeout(function () {
        var inp = document.getElementById("cw-input");
        if (inp) inp.focus();
      }, 100);
    } else {
      panel.classList.remove("open");
    }
  }

  function toggleOpen() {
    isOpen = !isOpen;
    renderOpenState();
  }

  // Force the widget open — used by the global API below so external
  // elements (e.g. a "chat with us" icon placed elsewhere on the page)
  // can open the chat without needing to know its current state.
  function openPanel() {
    isOpen = true;
    renderOpenState();
  }

  function sendMessage() {
    if (isLoading) return;
    var inp = document.getElementById("cw-input");
    if (!inp) return;
    var text = inp.value.trim();
    if (!text) return;
    inp.value = "";
    inp.style.height = "auto";
    addMessage("user", text);
    isLoading = true;
    var sendBtn = document.getElementById("cw-send");
    if (sendBtn) sendBtn.disabled = true;
    showTyping();

    var reqHeaders = { "Content-Type": "application/json" };
    if (sessionToken) reqHeaders["x-widget-session-token"] = sessionToken;

    fetch(apiBase + "/widget/" + encodeURIComponent(widgetKey) + "/chat?stream=1", {
      method: "POST",
      headers: reqHeaders,
      body: JSON.stringify({ message: text, sessionId: sessionId, sessionToken: sessionToken, lang: voiceLang, stream: true }),
    })
      .then(function (r) {
        var ct = (r.headers && r.headers.get("content-type")) || "";
        if (ct.indexOf("text/event-stream") !== -1 && r.body && r.body.getReader) {
          var reader = r.body.getReader();
          var decoder = new TextDecoder("utf-8");
          var buf = "";
          var streamIdx = -1;
          var finalText = "";

          function pump() {
            return reader.read().then(function (res) {
              if (res.done) {
                hideTyping();
                isLoading = false;
                if (sendBtn) sendBtn.disabled = false;
                if (finalText && autoSpeak) speak(finalText);
                return;
              }
              buf += decoder.decode(res.value, { stream: true });
              var parts = buf.split("\n\n");
              buf = parts.pop() || "";
              for (var i = 0; i < parts.length; i++) {
                var line = parts[i].trim();
                if (line.indexOf("data:") !== 0) continue;
                try {
                  var evt = JSON.parse(line.slice(5).trim());
                  if (evt.delta) {
                    if (streamIdx === -1) {
                      hideTyping();
                      messages.push({ role: "bot", text: "" });
                      streamIdx = messages.length - 1;
                    }
                    messages[streamIdx].text += evt.delta;
                    renderMessages();
                  }
                  if (evt.done) {
                    if (evt.sessionToken) {
                      sessionToken = evt.sessionToken;
                      localStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
                    }
                    if (evt.response) {
                      finalText = evt.response;
                      if (streamIdx === -1) {
                        hideTyping();
                        messages.push({ role: "bot", text: evt.response, chatLogId: evt.chatLogId || null });
                        renderMessages();
                      } else {
                        messages[streamIdx].text = evt.response;
                        if (evt.chatLogId) messages[streamIdx].chatLogId = evt.chatLogId;
                        renderMessages();
                      }
                    }
                  }
                  if (evt.error) {
                    hideTyping();
                    addMessage("bot", "⚠️ " + evt.error);
                  }
                } catch (e) {}
              }
              return pump();
            });
          }
          return pump();
        }
        return r.json().then(function (data) {
          hideTyping();
          isLoading = false;
          if (sendBtn) sendBtn.disabled = false;
          if (data.sessionToken) {
            sessionToken = data.sessionToken;
            localStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
          }
          if (data.response) {
            messages.push({ role: "bot", text: data.response, chatLogId: data.chatLogId || null });
            renderMessages();
            if (autoSpeak) speak(data.response);
          } else if (data.error) {
            addMessage("bot", "⚠️ " + data.error);
          }
        });
      })
      .catch(function () {
        hideTyping();
        isLoading = false;
        if (sendBtn) sendBtn.disabled = false;
        addMessage("bot", "⚠️ Connection error. Please try again.");
      });
  }

  function setActiveLangButtons() {
    var enBtn = document.getElementById("cw-lang-en");
    var arBtn = document.getElementById("cw-lang-ar");
    if (enBtn) enBtn.classList.toggle("active", voiceLang === "en");
    if (arBtn) arBtn.classList.toggle("active", voiceLang === "ar");
  }

  function stopRecording() {
    isRecording = false;
    var mic = document.getElementById("cw-mic");
    if (mic) mic.classList.remove("recording");
    if (recognizer) {
      try { recognizer.stop(); } catch (e) {}
    }
  }

  function startRecording() {
    if (!SpeechRecognitionCtor || isLoading) return;
    if (isRecording) {
      stopRecording();
      return;
    }
    recognizer = new SpeechRecognitionCtor();
    recognizer.lang = voiceLang === "ar" ? "ar-SA" : (voiceLang === "en" ? "en-US" : navigator.language || "en-US");
    recognizer.interimResults = false;
    recognizer.maxAlternatives = 1;

    isRecording = true;
    var mic = document.getElementById("cw-mic");
    if (mic) mic.classList.add("recording");

    recognizer.onresult = function (event) {
      var transcript = event.results && event.results[0] && event.results[0][0] && event.results[0][0].transcript;
      if (transcript && transcript.trim()) {
        var inp = document.getElementById("cw-input");
        if (inp) inp.value = transcript.trim();
        sendMessage();
      }
    };
    recognizer.onerror = function () {
      stopRecording();
    };
    recognizer.onend = function () {
      stopRecording();
    };

    try {
      recognizer.start();
    } catch (e) {
      stopRecording();
    }
  }

  function bindEvents() {
    var btn = document.getElementById("cw-btn");
    var close = document.getElementById("cw-close");
    var send = document.getElementById("cw-send");
    var inp = document.getElementById("cw-input");
    var mic = document.getElementById("cw-mic");
    var speakToggle = document.getElementById("cw-speak-toggle");
    var langEn = document.getElementById("cw-lang-en");
    var langAr = document.getElementById("cw-lang-ar");
    var resize = document.getElementById("cw-resize");

    if (btn) {
      btn.addEventListener("pointerdown", startFabDrag);
      btn.addEventListener("pointermove", moveFabDrag);
      btn.addEventListener("pointerup", finishFabDrag);
      btn.addEventListener("pointercancel", finishFabDrag);
      btn.addEventListener("click", function () {
        if (fabWasMoved) {
          fabWasMoved = false;
          return;
        }
        toggleOpen();
      });
    }
    if (resize) {
      resize.addEventListener("pointerdown", startPanelResize);
      resize.addEventListener("pointermove", movePanelResize);
      resize.addEventListener("pointerup", finishPanelResize);
      resize.addEventListener("pointercancel", finishPanelResize);
      resize.addEventListener("keydown", resizePanelByKeyboard);
    }
    if (close) close.addEventListener("click", toggleOpen);
    if (send) send.addEventListener("click", sendMessage);
    if (inp) {
      inp.addEventListener("keydown", function (e) {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          sendMessage();
        }
      });
      inp.addEventListener("input", function () {
        this.style.height = "auto";
        this.style.height = Math.min(this.scrollHeight, 80) + "px";
      });
    }

    if (mic) {
      if (!SpeechRecognitionCtor) {
        mic.classList.add("unsupported");
      } else {
        mic.addEventListener("click", startRecording);
      }
    }

    if (speakToggle) {
      speakToggle.classList.toggle("active", autoSpeak);
      if (!speechSynth) {
        speakToggle.style.display = "none";
      } else {
        speakToggle.addEventListener("click", function () {
          autoSpeak = !autoSpeak;
          localStorage.setItem(SPEAK_KEY, autoSpeak ? "1" : "0");
          speakToggle.classList.toggle("active", autoSpeak);
        });
      }
    }

    if (langEn && langAr) {
      if (!SpeechRecognitionCtor && !speechSynth) {
        document.getElementById("cw-toolbar").querySelector("#cw-lang-toggle").style.display = "none";
      }
      setActiveLangButtons();
      langEn.addEventListener("click", function () {
        voiceLang = "en";
        localStorage.setItem(VOICE_LANG_KEY, voiceLang);
        setActiveLangButtons();
      });
      langAr.addEventListener("click", function () {
        voiceLang = "ar";
        localStorage.setItem(VOICE_LANG_KEY, voiceLang);
        setActiveLangButtons();
      });
    }
  }

  function fetchConfig() {
    var configUrl = apiBase + "/widget/" + encodeURIComponent(widgetKey) + "/config";
    if (sessionId) {
      configUrl += "?sessionId=" + encodeURIComponent(sessionId);
    }
    var headers = {};
    if (sessionToken) headers["x-widget-session-token"] = sessionToken;

    fetch(configUrl, { headers: headers })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (data.sessionToken) {
          sessionToken = data.sessionToken;
          localStorage.setItem(SESSION_TOKEN_KEY, sessionToken);
        }
        if (data.sessionId && !sessionId) {
          sessionId = data.sessionId;
          localStorage.setItem(SESSION_KEY, sessionId);
        }
        if (data.name) {
          companyName = data.name;
          var titleEl = document.getElementById("cw-title");
          if (titleEl) titleEl.textContent = data.name;
        }
        if (!hasStoredFabPosition) {
          if (Number.isFinite(data.fabPositionX)) fabPositionX = Math.min(96, Math.max(4, data.fabPositionX));
          if (Number.isFinite(data.fabPositionY)) fabPositionY = Math.min(96, Math.max(4, data.fabPositionY));
          applyFabPosition();
        }
        var badge = document.getElementById("cw-badge");
        if (badge && data.isActive) badge.style.display = "block";
      })
      .catch(function () {});
  }

  function init() {
    createStyles();
    createHTML();
    applyFabPosition();
    bindEvents();
    window.addEventListener("resize", applyPanelSize);
    fetchConfig();

    // Expose a small global API so other elements on the page (e.g. a
    // "chat with us" icon) can open this widget programmatically:
    //   window.ChatWidget.open()                 — opens the (only) widget
    //   window.ChatWidget.open("<widgetKey>")     — opens a specific widget
    //                                                when multiple are embedded
    window.ChatWidget = window.ChatWidget || {};
    var previousOpen = window.ChatWidget.open;
    window.ChatWidget.open = function (key) {
      if (!key || key === widgetKey) {
        openPanel();
      } else if (typeof previousOpen === "function") {
        previousOpen(key);
      }
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
