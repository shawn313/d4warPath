const http = require("http");
const express = require("express");
const path = require("path");
const crypto = require("crypto");

const app = express();

app.use(express.json());

/** @typedef {{ id: string, text: string, done: boolean }} TaskItem */
/** @typedef {{ id: string, displayName: string, tasks: TaskItem[] }} Member */
/** @typedef {{ code: string, members: Member[], listeners: Set<import("http").ServerResponse> }} Group */

/** @type {Map<string, Group>} */
const groups = new Map();

const MAX_MEMBERS = 4;
const MAX_TASKS_PER_MEMBER = 30;
const MAX_TASK_TEXT_LEN = 120;

function randomCode() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 6; i++) {
    out += chars[crypto.randomInt(chars.length)];
  }
  return out;
}

function getGroup(code) {
  return groups.get(code.toUpperCase());
}

function broadcast(group) {
  const payload = JSON.stringify(serializeGroup(group));
  for (const res of group.listeners) {
    try {
      res.write(`data: ${payload}\n\n`);
    } catch {
      group.listeners.delete(res);
    }
  }
}

function ensureTasks(member) {
  if (!Array.isArray(member.tasks)) {
    member.tasks = [];
  }
}

function serializeGroup(group) {
  return {
    code: group.code,
    members: group.members.map((m) => {
      ensureTasks(m);
      return {
        id: m.id,
        displayName: m.displayName,
        tasks: m.tasks.map((t) => ({ id: t.id, text: t.text, done: !!t.done })),
      };
    }),
    maxMembers: MAX_MEMBERS,
  };
}

app.post("/api/groups", (req, res) => {
  let code = randomCode();
  while (groups.has(code)) code = randomCode();

  const displayName =
    typeof req.body?.displayName === "string" && req.body.displayName.trim()
      ? req.body.displayName.trim().slice(0, 24)
      : "Host";

  const memberId = crypto.randomUUID();
  /** @type {Group} */
  const group = {
    code,
    members: [
      {
        id: memberId,
        displayName,
        tasks: [],
      },
    ],
    listeners: new Set(),
  };
  groups.set(code, group);

  res.json({
    code,
    memberId,
    group: serializeGroup(group),
  });
});

app.post("/api/groups/:code/join", (req, res) => {
  const group = getGroup(req.params.code);
  if (!group) {
    return res.status(404).json({ error: "Group not found. Check the code." });
  }
  if (group.members.length >= MAX_MEMBERS) {
    return res.status(403).json({ error: "This group is full (4 players)." });
  }

  const displayName =
    typeof req.body?.displayName === "string" && req.body.displayName.trim()
      ? req.body.displayName.trim().slice(0, 24)
      : `Player ${group.members.length + 1}`;

  const memberId = crypto.randomUUID();
  group.members.push({
    id: memberId,
    displayName,
    tasks: [],
  });
  broadcast(group);

  res.json({
    memberId,
    group: serializeGroup(group),
  });
});

app.get("/api/groups/:code", (req, res) => {
  const group = getGroup(req.params.code);
  if (!group) {
    return res.status(404).json({ error: "Group not found." });
  }
  res.json(serializeGroup(group));
});

app.post("/api/groups/:code/members/:memberId/tasks", (req, res) => {
  const group = getGroup(req.params.code);
  if (!group) {
    return res.status(404).json({ error: "Group not found." });
  }

  const member = group.members.find((m) => m.id === req.params.memberId);
  if (!member) {
    return res.status(404).json({ error: "Member not in this group." });
  }
  ensureTasks(member);

  const raw =
    typeof req.body?.text === "string" ? req.body.text.trim().replace(/\s+/g, " ") : "";
  if (!raw) {
    return res.status(400).json({ error: "Task text is required." });
  }
  if (raw.length > MAX_TASK_TEXT_LEN) {
    return res.status(400).json({ error: `Task text must be at most ${MAX_TASK_TEXT_LEN} characters.` });
  }
  if (member.tasks.length >= MAX_TASKS_PER_MEMBER) {
    return res.status(400).json({ error: `You can have at most ${MAX_TASKS_PER_MEMBER} tasks.` });
  }

  const task = {
    id: crypto.randomUUID(),
    text: raw,
    done: false,
  };
  member.tasks.push(task);
  broadcast(group);
  res.json(serializeGroup(group));
});

app.patch("/api/groups/:code/members/:memberId/tasks/:taskId", (req, res) => {
  const group = getGroup(req.params.code);
  if (!group) {
    return res.status(404).json({ error: "Group not found." });
  }

  const member = group.members.find((m) => m.id === req.params.memberId);
  if (!member) {
    return res.status(404).json({ error: "Member not in this group." });
  }
  ensureTasks(member);

  const task = member.tasks.find((t) => t.id === req.params.taskId);
  if (!task) {
    return res.status(404).json({ error: "Task not found." });
  }

  if (typeof req.body?.done === "boolean") {
    task.done = req.body.done;
  } else {
    task.done = !task.done;
  }

  broadcast(group);
  res.json(serializeGroup(group));
});

app.delete("/api/groups/:code/members/:memberId/tasks/:taskId", (req, res) => {
  const group = getGroup(req.params.code);
  if (!group) {
    return res.status(404).json({ error: "Group not found." });
  }

  const member = group.members.find((m) => m.id === req.params.memberId);
  if (!member) {
    return res.status(404).json({ error: "Member not in this group." });
  }
  ensureTasks(member);

  const before = member.tasks.length;
  member.tasks = member.tasks.filter((t) => t.id !== req.params.taskId);
  if (member.tasks.length === before) {
    return res.status(404).json({ error: "Task not found." });
  }

  broadcast(group);
  res.json(serializeGroup(group));
});

app.get("/api/groups/:code/events", (req, res) => {
  const group = getGroup(req.params.code);
  if (!group) {
    return res.status(404).json({ error: "Group not found." });
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  group.listeners.add(res);
  res.write(`data: ${JSON.stringify(serializeGroup(group))}\n\n`);

  req.on("close", () => {
    group.listeners.delete(res);
  });
});

app.use((req, res, next) => {
  if (req.path.startsWith("/api")) {
    return res.status(404).json({ error: "API route not found." });
  }
  next();
});

app.use(express.static(path.join(__dirname, "public")));

const defaultPort = Number(process.env.PORT) || 3000;
const maxPortAttempts = 25;

function listenWithFallback(port, attemptsLeft) {
  const server = http.createServer(app);
  server.on("error", (err) => {
    if (err.code === "EADDRINUSE" && attemptsLeft > 0) {
      const next = port + 1;
      console.warn(`Port ${port} is already in use — trying ${next}…`);
      listenWithFallback(next, attemptsLeft - 1);
    } else {
      console.error(err.message);
      if (err.code === "EADDRINUSE") {
        console.error("Stop the other program using this port, or run: set PORT=3050 && npm start");
      }
      process.exit(1);
    }
  });
  server.listen(port, () => {
    console.log(`D4 War Plans Tracker at http://localhost:${port}`);
  });
}

listenWithFallback(defaultPort, maxPortAttempts);
