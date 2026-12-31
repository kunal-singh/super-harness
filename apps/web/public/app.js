const byId = (id) => document.getElementById(id);
const element = (tag, props, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};

// The conversation is in the address, so a reload or a second tab opens the same one.
if (!location.hash) history.replaceState(null, "", `#${crypto.randomUUID()}`);
addEventListener("hashchange", () => location.reload());
const url = new URL(`/conversations/${location.hash.slice(1)}`, location.href);
url.protocol = url.protocol.replace("http", "ws");

let socket;
let shownApprovals = "";

function send(action) {
  if (socket.readyState !== WebSocket.OPEN) {
    byId("status").textContent = "Not connected. Nothing was sent.";
    return false;
  }
  socket.send(JSON.stringify(action));
  return true;
}

function message({ role, text, cutOff, actor, decision }) {
  const from = role === "user" ? `${actor?.name ?? "Harness"}: ` : "";
  const decided = decision
    ? `\n[${decision.approved ? "approved" : "rejected"} by ${decision.actor.name}]`
    : "";
  const node = element("div", {
    textContent: `${from}${text}${cutOff ? " [cut off]" : ""}${decided}`,
  });
  node.dataset.role = role;
  return node;
}

function approval({ taskId, toolName, args }) {
  const reason = element("input", { placeholder: "Reason to reject", ariaLabel: "Reason" });
  const decide = (approved) => send({ type: "decide", taskId, approved, reason: reason.value });
  return element(
    "div",
    { className: "approval" },
    element("strong", { textContent: `Allow ${toolName}?` }),
    element("pre", { textContent: JSON.stringify(args, null, 2) }),
    element(
      "div",
      {},
      element("button", { textContent: "Approve", onclick: () => decide(true) }),
      reason,
      element("button", { textContent: "Reject", onclick: () => decide(false) }),
    ),
  );
}

function show({ error, status, messages, partial, approvals, failure }) {
  if (error) {
    byId("status").textContent = `Error: ${error}`;
    return;
  }
  const shown = messages.filter(({ text, cutOff }) => text || cutOff).map(message);
  if (partial) shown.push(message({ role: "assistant", text: partial }));
  byId("messages").replaceChildren(...shown);
  // Redraw only on a change, so a half-typed reason stays.
  const key = JSON.stringify(approvals);
  if (key !== shownApprovals) byId("approvals").replaceChildren(...approvals.map(approval));
  shownApprovals = key;
  byId("status").textContent = failure ? `${status}: ${failure}` : status;
}

function connect() {
  url.searchParams.set("name", byId("name").value);
  socket = new WebSocket(url);
  socket.onmessage = ({ data }) => show(JSON.parse(data));
  socket.onclose = () => {
    byId("status").textContent = "Disconnected. Reconnecting…";
    setTimeout(connect, 1000);
  };
}
byId("name").value = localStorage.getItem("name") ?? "";
connect();

// The server ties the name to the connection, so a new name needs a new one.
byId("name").onchange = () => {
  localStorage.setItem("name", byId("name").value);
  socket.close();
};
byId("start").onsubmit = (event) => {
  event.preventDefault();
  if (send({ type: "start", text: byId("text").value })) byId("text").value = "";
};
byId("stop").onclick = () => send({ type: "stop" });
