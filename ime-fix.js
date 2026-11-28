(function () {
  "use strict";

  const SITES = {
    "gemini.google.com": {
      editor: '.ql-editor[contenteditable="true"]',
      sendButtons: [
        'button[aria-label="메시지 보내기"]',
        'button[aria-label="Send message"]',
        // Language-independent fallback; the container switches to ".stop"
        // while a response is being generated.
        ".send-button.submit > button"
      ],
      enterSends: () => true
    },
    "aistudio.google.com": {
      // Only the prompt box; textareas that edit earlier turns keep their own
      // Enter handling.
      editor: [
        "ms-prompt-box textarea",
        "ms-prompt-input-wrapper textarea",
        "ms-chunk-input textarea"
      ].join(","),
      // While a response is generated the button turns into Stop with
      // type="button", so type="submit" never matches the stop button.
      sendButtons: [
        'ms-run-button button[type="submit"]',
        'button[aria-label="Run"][type="submit"]'
      ],
      enterSends: aiStudioEnterSends
    }
  };
  const SITE = SITES[location.hostname];
  if (!SITE) {
    return;
  }

  const EDITOR_SELECTOR = SITE.editor;
  const SEND_BUTTON_SELECTORS = SITE.sendButtons;
  const INSTANCE_EVENT = "fix-kr-gemini:ime-fix";
  // After we click send, a plain Enter that reaches the site this soon is the
  // same key press (or its keyup), not a new message. Letting it through can
  // send the prompt a second time while the editor is not cleared yet, which
  // starts two responses at once.
  const AFTER_SEND_MS = 1000;
  // Hangul Jamo, Compatibility Jamo, Jamo Extended-A/B and Syllables.
  const HANGUL = /[ᄀ-ᇿ㄰-㆏ꥠ-꥿가-퟿]/;

  // background.js injects this script into tabs that were already open when
  // the extension was installed or updated. Retire any previous instance so
  // only one handles Enter.
  document.dispatchEvent(new Event(INSTANCE_EVENT));

  const lifetime = new AbortController();
  const listenerOptions = { capture: true, signal: lifetime.signal };
  document.addEventListener(INSTANCE_EVENT, stop, {
    once: true,
    signal: lifetime.signal
  });

  let composingEditor = null;
  let pendingEditor = null;
  let sendTimer = null;
  let committedText = "";
  let lastClickedText = "";
  let lastClickedAt = 0;

  // AI Studio can be set to send with Ctrl+Enter, where plain Enter is a
  // newline. The choice is stored in the page's localStorage.
  function aiStudioEnterSends() {
    try {
      const pref = JSON.parse(localStorage.getItem("aiStudioUserPreference"));
      return pref?.enterKeyBehavior !== 2;
    } catch {
      return true;
    }
  }

  function getEditor(target) {
    if (!(target instanceof Element)) {
      return null;
    }

    return target.closest(EDITOR_SELECTOR);
  }

  function isPlainEnter(event) {
    // Windows IMEs may expose key="Process" while code still identifies Enter.
    // 229 alone is not enough: it is also used for ordinary composition keys.
    return (
      (event.key === "Enter" ||
        event.code === "Enter" ||
        event.code === "NumpadEnter") &&
      !event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    );
  }

  function isImeEnter(event, editor) {
    return Boolean(
      event.isComposing ||
      event.keyCode === 229 ||
      composingEditor === editor
    );
  }

  function getEditorText(editor) {
    const text =
      editor instanceof HTMLTextAreaElement ? editor.value : editor.textContent;

    return (text || "")
      .replace(/\u200B/g, "")
      .replace(/\u00A0/g, " ")
      .trim();
  }

  function isVisible(element) {
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();

    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      rect.width > 0 &&
      rect.height > 0
    );
  }

  function findSendButton() {
    for (const selector of SEND_BUTTON_SELECTORS) {
      const buttons = document.querySelectorAll(selector);

      for (const button of buttons) {
        if (
          !button.disabled &&
          button.getAttribute("aria-disabled") !== "true" &&
          isVisible(button)
        ) {
          return button;
        }
      }
    }

    return null;
  }

  // True for an Enter that would repeat the send we just made: it comes right
  // after our click and the editor still holds the sent text (or is empty).
  function isEchoOfOurSend(event, editor) {
    if (!isPlainEnter(event) || Date.now() - lastClickedAt >= AFTER_SEND_MS) {
      return false;
    }

    const text = getEditorText(editor);
    return text === "" || text === lastClickedText;
  }

  function swallow(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function clearPending(editor) {
    if (!editor || pendingEditor === editor) {
      pendingEditor = null;
      clearTimeout(sendTimer);
      sendTimer = null;
    }
  }

  function sendAfterComposition(editor) {
    if (!editor || pendingEditor !== editor || composingEditor === editor) {
      return;
    }

    // Only a Hangul commit means "send". Enter that picks a Hanja candidate or
    // confirms a Japanese/Chinese conversion must only finish the conversion.
    if (
      !editor.isConnected ||
      !getEditorText(editor) ||
      !HANGUL.test(committedText)
    ) {
      clearPending(editor);
      return;
    }

    const button = findSendButton();
    if (!button) {
      clearPending(editor);
      return;
    }

    const text = getEditorText(editor);
    const now = Date.now();
    if (text === lastClickedText && now - lastClickedAt < 500) {
      clearPending(editor);
      return;
    }

    lastClickedText = text;
    lastClickedAt = now;
    clearPending(editor);
    button.click();
  }

  function scheduleSend(editor) {
    if (!editor || pendingEditor !== editor || sendTimer !== null) {
      return;
    }

    sendTimer = setTimeout(function () {
      sendTimer = null;
      sendAfterComposition(editor);
    }, 0);
  }

  function stop() {
    clearPending(null);
    lifetime.abort();
  }

  // A content script left behind by a disabled or removed extension loses its
  // runtime id; step aside so the site's own Enter handling comes back.
  function isOrphaned() {
    if (globalThis.chrome?.runtime?.id) {
      return false;
    }

    stop();
    return true;
  }

  window.addEventListener(
    "compositionstart",
    function (event) {
      const editor = getEditor(event.target);
      if (editor) {
        composingEditor = editor;
        committedText = "";
      }
    },
    listenerOptions
  );

  window.addEventListener(
    "compositionend",
    function (event) {
      const editor = getEditor(event.target);
      if (!editor) {
        return;
      }

      if (composingEditor === editor) {
        composingEditor = null;
      }
      committedText = event.data || "";

      // Empty composition data means that the IME composition was cancelled.
      if (pendingEditor === editor && event.data === "") {
        clearPending(editor);
        return;
      }

      scheduleSend(editor);
    },
    listenerOptions
  );

  window.addEventListener(
    "keydown",
    function (event) {
      const editor = getEditor(event.target);
      if (!editor || isOrphaned()) {
        return;
      }

      if (event.key === "Escape" || event.code === "Escape") {
        clearPending(editor);
        return;
      }

      if (!isPlainEnter(event) || !SITE.enterSends()) {
        return;
      }

      if (isEchoOfOurSend(event, editor)) {
        swallow(event);
        return;
      }

      if (event.repeat) {
        return;
      }

      // Shift+Enter and all non-IME Enter events keep the site's native
      // behavior. A native Enter that arrives while a send is still pending
      // sends on its own, so drop ours to avoid sending twice.
      if (!isImeEnter(event, editor)) {
        clearPending(editor);
        return;
      }

      // Do not cancel this keydown: the IME needs its default action to commit
      // the final syllable. The send is deferred until compositionend.
      pendingEditor = editor;

      // Keep the IME default action, but don't let the site also send this Enter.
      event.stopImmediatePropagation();

      // Some browser/IME combinations dispatch compositionend before keydown.
      // isComposing/keyCode=229 can still identify that IME keydown.
      if (composingEditor !== editor) {
        scheduleSend(editor);
      }
    },
    listenerOptions
  );

  window.addEventListener(
    "keyup",
    function (event) {
      const editor = getEditor(event.target);
      if (!editor || isOrphaned()) {
        return;
      }

      if (SITE.enterSends() && isEchoOfOurSend(event, editor)) {
        swallow(event);
        return;
      }

      if (
        pendingEditor === editor &&
        isPlainEnter(event) &&
        !event.isComposing &&
        composingEditor !== editor
      ) {
        scheduleSend(editor);
      }
    },
    listenerOptions
  );
})();
