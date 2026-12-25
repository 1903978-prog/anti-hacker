// Lenovo chat page. Chats live only in this browser (localStorage); the server stores nothing.
(() => {
  const KEY = "secval.lenovoChat.v1";
  const $ = (id) => document.getElementById(id);
  const log = $("log"), input = $("input"), send = $("send"), stop = $("stop"), list = $("list"), signin = $("signin");
  let chats = [];
  let current = null;
  let ctl = null;

  function load() {
    try { chats = JSON.parse(localStorage.getItem(KEY) || "[]"); } catch { chats = []; }
    if (!Array.isArray(chats)) chats = [];
  }
  function save() {
    try { localStorage.setItem(KEY, JSON.stringify(chats.slice(0, 30))); } catch { /* storage full or blocked: chat still works */ }
  }

  // Small, safe Markdown: everything is escaped first, only a few shapes are turned back into tags (no links, no raw HTML).
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  function inline(s) {
    return esc(s).replace(/`([^`\n]+)`/g, "<code>$1</code>").replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>").replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  }
  function md(text) {
    const parts = text.split(/```/);
    return parts.map((part, i) => {
      if (i % 2 === 1) return "<pre tabindex=\"0\"><code>" + esc(part.replace(/^[^\n]*\n/, "")) + "</code></pre>"; // drop the language word
      const out = [];
      let listTag = null;
      const close = () => { if (listTag) { out.push("</" + listTag + ">"); listTag = null; } };
      for (const raw of part.split("\n")) {
        const ul = /^\s*[-*]\s+(.*)$/.exec(raw), ol = /^\s*\d+[.)]\s+(.*)$/.exec(raw), h = /^(#{1,4})\s+(.*)$/.exec(raw);
        if (ul || ol) {
          const tag = ul ? "ul" : "ol";
          if (listTag !== tag) { close(); out.push("<" + tag + ">"); listTag = tag; }
          out.push("<li>" + inline((ul || ol)[1]) + "</li>");
        } else {
          close();
          if (h) out.push("<h" + (h[1].length < 3 ? 3 : 4) + ">" + inline(h[2]) + "</h" + (h[1].length < 3 ? 3 : 4) + ">");
          else if (raw.trim()) out.push("<p>" + inline(raw) + "</p>");
        }
      }
      close();
      return out.join("");
    }).join("");
  }

  function renderList() {
    list.textContent = "";
    for (const c of chats) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "item";
      b.textContent = c.title || "New chat";
      b.title = c.title || "New chat";
      b.setAttribute("aria-current", c === current ? "true" : "false");
      b.addEventListener("click", () => { if (!ctl) { current = c; render(); } });
      list.appendChild(b);
    }
  }

  function msgNode(m, idx, last) {
    const wrap = document.createElement("div");
    wrap.className = "msg " + (m.error ? "err " : "") + m.role;
    const who = document.createElement("div");
    who.className = "who";
    who.textContent = m.role === "user" ? "You" : "Lenovo";
    const body = document.createElement("div");
    body.className = "body";
    if (m.role === "user") body.textContent = m.content;
    else body.innerHTML = md(m.content) || "<p>…</p>";
    wrap.append(who, body);
    if (m.role === "assistant" && !ctl && m.content) {
      const t = document.createElement("div");
      t.className = "tools";
      const copy = document.createElement("button");
      copy.type = "button"; copy.className = "ghost"; copy.textContent = "Copy";
      copy.addEventListener("click", () => { navigator.clipboard?.writeText(m.content).then(() => { copy.textContent = "Copied"; setTimeout(() => (copy.textContent = "Copy"), 1500); }, () => {}); });
      t.appendChild(copy);
      if (last) {
        const re = document.createElement("button");
        re.type = "button"; re.className = "ghost"; re.textContent = "Regenerate";
        re.addEventListener("click", () => { current.messages.splice(idx, 1); ask(); });
        t.appendChild(re);
      }
      wrap.appendChild(t);
    }
    return wrap;
  }

  function render() {
    renderList();
    log.textContent = "";
    const msgs = current ? current.messages : [];
    if (!msgs.length) {
      const e = document.createElement("div");
      e.className = "empty";
      e.innerHTML = "<h2>How can I help?</h2><p>Ask anything. Your questions go to your own Lenovo, not to a cloud service.</p>";
      log.appendChild(e);
    }
    msgs.forEach((m, i) => log.appendChild(msgNode(m, i, i === msgs.length - 1)));
    log.scrollTop = log.scrollHeight;
  }

  function busy(on) {
    send.hidden = on; stop.hidden = !on; input.disabled = on;
    log.setAttribute("aria-busy", on ? "true" : "false");
    if (!on) input.focus();
  }

  async function ask() {
    const msgs = current.messages;
    const reply = { role: "assistant", content: "" };
    msgs.push(reply);
    ctl = new AbortController();
    busy(true);
    render();
    const node = () => log.lastElementChild?.querySelector(".body");
    try {
      const r = await fetch("/api/lenovo/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
        signal: ctl.signal,
        // Error notices ("Could not reach secval.") are for the reader only: never send them back to the model as its own words.
        body: JSON.stringify({ messages: msgs.slice(0, -1).filter((m) => !m.error).map((m) => ({ role: m.role, content: m.content })) }),
      });
      if (r.status === 401) { signin.hidden = false; msgs.pop(); return; }
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        reply.error = true;
        reply.content = j.error || (r.status === 429 ? "Too many messages. Wait a minute." : "The chat failed (HTTP " + r.status + ").");
        return;
      }
      signin.hidden = true;
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const l = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!l) continue;
          let j;
          try { j = JSON.parse(l); } catch { continue; }
          if (j.t) { reply.content += j.t; const n = node(); if (n) { n.innerHTML = md(reply.content); log.scrollTop = log.scrollHeight; } }
          if (j.truncated) reply.content += "\n\n(answer cut: too long)";
          if (j.error) { reply.error = !reply.content; reply.content += (reply.content ? "\n\n" : "") + j.error; }
        }
      }
      // The stream ended cleanly but carried no text: say so instead of silently dropping the reply.
      if (!reply.content) { reply.error = true; reply.content = "The Lenovo sent no answer. Try again."; }
    } catch (e) {
      if (e && e.name === "AbortError") { if (!reply.content) msgs.pop(); }
      else if (reply.content && !reply.error) reply.content += "\n\n(connection lost: answer may be incomplete)";
      else { reply.error = true; reply.content = reply.content || "Could not reach secval."; }
    } finally {
      ctl = null;
      if (current && current.messages.length && current.messages[current.messages.length - 1] === reply && !reply.content) current.messages.pop();
      save();
      busy(false);
      render();
    }
  }

  function newChat() {
    if (ctl) return;
    if (current && !current.messages.length) return;
    current = { title: "", messages: [] };
    chats.unshift(current);
    render();
    input.focus();
  }

  $("form").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text || ctl) return;
    if (!current) newChat();
    if (!current.title) current.title = text.slice(0, 40);
    current.messages.push({ role: "user", content: text });
    input.value = "";
    input.style.height = "auto";
    ask();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("form").requestSubmit(); }
  });
  input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 200) + "px"; });
  stop.addEventListener("click", () => ctl && ctl.abort());
  $("newChat").addEventListener("click", newChat);
  $("wipe").addEventListener("click", () => {
    if (ctl || !chats.length) return;
    if (!confirm("Delete all chats from this browser?")) return;
    chats = []; current = null; save(); newChat();
  });

  load();
  chats = chats.filter((c) => c && Array.isArray(c.messages));
  current = chats.find((c) => c.messages.length) || null;
  if (!current) { current = { title: "", messages: [] }; chats.unshift(current); }
  render();
  input.focus();
})();
