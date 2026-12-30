const statusElements = {
  badge: document.querySelector("#whatsapp-badge"),
  phase: document.querySelector("#whatsapp-phase"),
  detail: document.querySelector("#whatsapp-detail"),
  count: document.querySelector("#message-count"),
  qr: document.querySelector("#qr-image"),
  qrPlaceholder: document.querySelector("#qr-placeholder"),
};

const statusTones = ["success", "pending", "danger", "muted"];

function statusTone(phase) {
  if (phase === "ready") return "success";
  if (["qr_required", "authenticated", "starting"].includes(phase)) {
    return "pending";
  }
  if (["error", "disconnected"].includes(phase)) return "danger";
  return "muted";
}

async function refreshStatus() {
  if (!statusElements.phase) return;
  try {
    const response = await fetch("/api/status", {
      headers: { Accept: "application/json" },
    });
    if (!response.ok) return;
    const payload = await response.json();
    const status = payload.whatsapp;
    const label = status.phase.replaceAll("_", " ");

    statusElements.phase.textContent = label;
    statusElements.detail.textContent = status.detail;
    statusElements.count.textContent = Number(
      payload.messageCount,
    ).toLocaleString();

    if (statusElements.badge) {
      statusElements.badge.textContent = label;
      statusElements.badge.classList.remove(...statusTones);
      statusElements.badge.classList.add(statusTone(status.phase));
    }

    if (statusElements.qr && statusElements.qrPlaceholder) {
      if (status.qrDataUrl) {
        statusElements.qr.src = status.qrDataUrl;
        statusElements.qr.hidden = false;
        statusElements.qrPlaceholder.hidden = true;
      } else {
        statusElements.qr.removeAttribute("src");
        statusElements.qr.hidden = true;
        statusElements.qrPlaceholder.hidden = false;
        const strong = statusElements.qrPlaceholder.querySelector("strong");
        const small = statusElements.qrPlaceholder.querySelector("small");
        if (strong) {
          strong.textContent =
            status.phase === "ready" ? "Connected" : "Waiting for WhatsApp";
        }
        if (small) small.textContent = status.detail;
      }
    }
  } catch {
    // The next poll will retry. Avoid turning a transient restart into UI noise.
  }
}

if (statusElements.phase) {
  window.setInterval(refreshStatus, 3000);
  void refreshStatus();
}

for (const form of document.querySelectorAll("form[data-confirm]")) {
  form.addEventListener("submit", (event) => {
    const message = form.dataset.confirm;
    if (message && !window.confirm(message)) {
      event.preventDefault();
    }
  });
}

const typewriterText = document.querySelector("[data-typewriter-text]");
if (
  typewriterText &&
  !window.matchMedia("(prefers-reduced-motion: reduce)").matches
) {
  const phrases = [
    "messistant",
    "messages get messy?",
    "messi scores but...",
    "messi also assists.",
    "messistant",
    "messaging, assisted.",
  ];
  const phrasePauses = [1700, 1700, 1700, 1700, 2600, 1700];
  const prefix = "mess";
  const pause = (milliseconds) =>
    new Promise((resolve) => window.setTimeout(resolve, milliseconds));

  void (async () => {
    let phraseIndex = 0;
    while (typewriterText.isConnected) {
      await pause(phrasePauses[phraseIndex]);
      while ([...typewriterText.textContent].length > prefix.length) {
        typewriterText.textContent = [
          ...typewriterText.textContent,
        ].slice(0, -1).join("");
        await pause(38);
      }
      await pause(650);

      phraseIndex = (phraseIndex + 1) % phrases.length;
      const phrase = phrases[phraseIndex];
      for (const character of phrase.slice(prefix.length)) {
        typewriterText.textContent += character;
        await pause(62);
      }
    }
  })();
}

const capabilityTabs = document.querySelector("[data-capability-tabs]");
if (capabilityTabs) {
  const tabs = [...capabilityTabs.querySelectorAll("[data-capability-target]")];
  const panels = [
    ...capabilityTabs.querySelectorAll("[data-capability-panel]"),
  ];

  const activateCapability = (id, updateUrl = true) => {
    for (const tab of tabs) {
      const active = tab.dataset.capabilityTarget === id;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.capabilityPanel !== id;
    }
    if (updateUrl) {
      const url = new URL(window.location.href);
      url.searchParams.set("selected", id);
      window.history.replaceState({}, "", url);
    }
  };

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", (event) => {
      event.preventDefault();
      activateCapability(tab.dataset.capabilityTarget);
    });
    tab.addEventListener("keydown", (event) => {
      let nextIndex = null;
      if (["ArrowDown", "ArrowRight"].includes(event.key)) {
        nextIndex = (index + 1) % tabs.length;
      } else if (["ArrowUp", "ArrowLeft"].includes(event.key)) {
        nextIndex = (index - 1 + tabs.length) % tabs.length;
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = tabs.length - 1;
      }
      if (nextIndex !== null) {
        event.preventDefault();
        const nextTab = tabs[nextIndex];
        activateCapability(nextTab.dataset.capabilityTarget);
        nextTab.focus();
      }
    });
  });
}

function addStickerDeleteButton(choice) {
  const name = choice.dataset.sticker;
  const item = document.createElement("div");
  item.className = "sticker-item";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "sticker-delete";
  remove.textContent = "Delete";
  remove.setAttribute("aria-label", `Delete sticker ${name}`);
  choice.replaceWith(item);
  item.append(choice, remove);
  remove.addEventListener("click", async () => {
    if (!window.confirm(`Delete sticker:${name}? Rules using it will skip this sticker.`)) return;
    const feedback = remove.form.querySelector("[data-sticker-feedback]");
    remove.disabled = true;
    try {
      const response = await fetch(`/api/stickers/${encodeURIComponent(name)}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csrf: remove.form.elements.csrf.value }),
      });
      if (!response.ok) {
        feedback.textContent = (await response.json()).error || "Sticker deletion failed.";
        return;
      }
      item.remove();
      feedback.textContent = `Deleted sticker:${name}.`;
    } catch {
      feedback.textContent = "Deletion failed. Check your admin session.";
    } finally {
      remove.disabled = false;
    }
  });
}

const picker = document.querySelector(".sticker-picker");
if (picker) {
  picker.querySelectorAll("[data-sticker]").forEach(addStickerDeleteButton);
  picker.addEventListener("click", (event) => {
    const choice = event.target.closest("[data-sticker]");
    if (!choice) return;
    const rules = choice.form.elements.namedItem("rules");
    const { value, selectionStart } = rules;
    const start = value.slice(0, selectionStart).lastIndexOf("\n") + 1;
    const next = value.indexOf("\n", selectionStart);
    const end = next === -1 ? value.length : next;
    const line = value.slice(start, end).trimEnd();
    const separator = !line.includes("=") ? " = " : /[=|]$/.test(line) ? " " : " | ";
    rules.setRangeText(
      separator + "sticker:" + choice.dataset.sticker,
      start + line.length,
      end,
      "end",
    );
    // On a fresh line leave the caret where the keyword belongs.
    if (!line.split("=", 1)[0].trim()) rules.setSelectionRange(start, start);
    rules.focus();
    rules.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const importer = document.querySelector("[data-sticker-import]");
if (importer && picker) {
  const nameInput = importer.querySelector("[data-sticker-name]");
  const fileInput = importer.querySelector("input[type=file]");
  const button = importer.querySelector("button");
  const status = importer.querySelector("[role=status]");
  fileInput.addEventListener("change", () => {
    if (!nameInput.value && fileInput.files.length) {
      nameInput.value = fileInput.files[0].name.replace(/\.webp$/i, "");
    }
  });
  button.addEventListener("click", async () => {
    const name = nameInput.value.trim().toLowerCase();
    const file = fileInput.files[0];
    if (!/^[a-z0-9_-]{1,48}$/.test(name)) {
      status.textContent = "Use 1–48 letters (a-z), digits, underscores or hyphens.";
      return;
    }
    if (!file || file.size > 512 * 1024) {
      status.textContent = "Choose a WebP sticker up to 512 KB.";
      return;
    }
    const existing = picker.querySelector(`[data-sticker="${name}"]`);
    if (existing && !window.confirm(`Replace sticker:${name}?`)) return;
    button.disabled = true;
    status.textContent = "Importing…";
    try {
      const bitmap = await createImageBitmap(file);
      bitmap.close();
      const data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result.split(",")[1]);
        reader.onerror = reject;
        reader.readAsDataURL(file);
      });
      const response = await fetch("/api/stickers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ csrf: button.form.elements.csrf.value, name, data }),
      });
      if (!response.ok) {
        status.textContent = (await response.json()).error || "Sticker import failed.";
        return;
      }
      const choice = existing || document.createElement("button");
      choice.type = "button";
      choice.className = "sticker-choice";
      choice.dataset.sticker = name;
      choice.title = name;
      choice.setAttribute("aria-label", `Add sticker ${name}`);
      const image = new Image(80, 80);
      image.alt = "";
      image.src = `/api/stickers/${name}?v=${Date.now()}`;
      const label = document.createElement("span");
      label.textContent = name;
      choice.replaceChildren(image, label);
      if (!existing) {
        picker.append(choice);
        addStickerDeleteButton(choice);
      }
      button.form.querySelector("[data-sticker-feedback]").textContent = "";
      choice.disabled = document.querySelector("[data-set-editor]").hidden;
      choice.focus();
      nameInput.value = "";
      fileInput.value = "";
      status.textContent = `Saved sticker:${name}.`;
    } catch {
      status.textContent = "Import failed. Check the WebP file and your admin session.";
    } finally {
      button.disabled = false;
    }
  });
}

const setEditor = document.querySelector("[data-set-editor]");
if (setEditor) {
  const form = setEditor.closest("form");
  const fields = form.elements;
  const sets = JSON.parse(form.querySelector("[data-initial-sets]").value);
  const list = form.querySelector("[data-set-list]");
  const groups = [...form.querySelectorAll('[name="groupIds"]')];
  const chats = [...fields.chatIds.options];
  const known = new Set(chats.map((option) => option.value));
  let index = 0;

  function captureSet() {
    const set = sets[index];
    if (!set) return;
    const manual = fields.manualChatIds.value
      .split(/[\n,]/)
      .map((id) => id.trim())
      .filter(Boolean);
    Object.assign(set, {
      name: fields.setName.value.trim(),
      enabled: fields.setEnabled.checked,
      accessMode: fields.accessMode.value,
      triggerOn: fields.triggerOn.value,
      groupIds: groups.filter((box) => box.checked).map((box) => box.value),
      directChatIds: [
        ...new Set([
          ...chats
            .filter((option) => option.selected)
            .map((option) => option.value),
          ...manual,
        ]),
      ],
      rules: fields.rules.value,
      replyPrefix: fields.setPrefix.value,
    });
  }

  function renderList() {
    list.replaceChildren();
    sets.forEach((set, position) => {
      const row = document.createElement("button");
      row.type = "button";
      row.setAttribute("aria-pressed", String(position === index));
      const title = document.createElement("strong");
      title.textContent = position + 1 + ". " + (set.name || "Untitled");
      const audience = document.createElement("small");
      audience.textContent =
        set.accessMode === "everyone"
          ? "All chats"
          : `${set.directChatIds.length} chats · ${set.groupIds.length} groups`;
      const state = document.createElement("span");
      state.textContent = set.enabled ? "Enabled" : "Disabled";
      state.className = set.enabled ? "set-on" : "";
      row.append(title, audience, state);
      row.onclick = () => {
        captureSet();
        showSet(position);
      };
      list.append(row);
    });
  }

  function showSet(position) {
    index = position;
    const set = sets[index];
    renderList();
    setEditor.hidden = !set;
    picker.querySelectorAll("[data-sticker]").forEach((choice) => {
      choice.disabled = !set;
    });
    if (!set) {
      list.textContent = "No sets. Create one to start adding rules.";
      return;
    }
    fields.setName.value = set.name;
    fields.setEnabled.checked = set.enabled;
    fields.accessMode.value = set.accessMode;
    fields.triggerOn.value = set.triggerOn;
    fields.setPrefix.value = set.replyPrefix;
    fields.rules.value = set.rules;
    groups.forEach((box) => {
      box.checked = set.groupIds.includes(box.value);
    });
    chats.forEach((option) => {
      option.selected = set.directChatIds.includes(option.value);
    });
    fields.manualChatIds.value = set.directChatIds
      .filter((id) => !known.has(id))
      .join("\n");
    form.querySelector("[data-set-up]").disabled = index === 0;
    form.querySelector("[data-set-down]").disabled = index === sets.length - 1;
  }

  function addSet(copy) {
    captureSet();
    const source = copy ? sets[index] : null;
    const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
    sets.push({
      accessMode: "allowlist",
      triggerOn: "incoming",
      rules: "",
      replyPrefix: "",
      directChatIds: [],
      groupIds: [],
      ...source,
      name: source ? source.name + " copy" : "New set",
      id,
      enabled: false,
    });
    showSet(sets.length - 1);
    fields.setName.focus();
    fields.setName.select();
  }

  function moveSet(delta) {
    captureSet();
    const [set] = sets.splice(index, 1);
    sets.splice(index + delta, 0, set);
    showSet(index + delta);
  }

  form.querySelector("[data-set-add]").onclick = () => addSet(false);
  form.querySelector("[data-set-copy]").onclick = () => addSet(true);
  form.querySelector("[data-set-up]").onclick = () => moveSet(-1);
  form.querySelector("[data-set-down]").onclick = () => moveSet(1);
  form.querySelector("[data-set-delete]").onclick = () => {
    captureSet();
    if (
      !window.confirm(
        `Delete set “${sets[index].name}” and its rules? Shared stickers will stay.`,
      )
    )
      return;
    sets.splice(index, 1);
    showSet(Math.max(0, Math.min(index, sets.length - 1)));
  };
  setEditor.addEventListener("input", (event) => {
    if (event.target === fields.rules || event.target === fields.setPrefix)
      return;
    captureSet();
    renderList();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    captureSet();
    const error = form.querySelector("[data-set-error]");
    const submit = form.querySelector("button[type=submit]");
    const payload = new URLSearchParams({
      csrf: fields.csrf.value,
      enabled: String(fields.enabled.checked),
      replyPrefix: fields.replyPrefix.value,
      sets: JSON.stringify(sets),
    });
    submit.disabled = true;
    error.hidden = true;
    try {
      const response = await fetch(form.action, {
        method: "POST",
        headers: { Accept: "application/json" },
        body: payload,
      });
      const result = await response.json();
      if (response.ok && result.saved) {
        window.location.assign(
          "/capabilities?selected=interjections&saved=Interjection+sets+saved",
        );
        return;
      }
      error.textContent = result.error || "Could not save your sets.";
    } catch {
      error.textContent =
        "Could not save your sets. Check your connection and admin session.";
    }
    error.hidden = false;
    submit.disabled = false;
  });
  showSet(0);
}
