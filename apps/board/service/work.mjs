import * as NodeSqlite from "node:sqlite";
import * as NodePath from "node:path";
import { sharedBoard } from "./inspector.mjs";
import { board } from "@vercel/board";
import { local } from "@vercel/board/backend-local";

const open = (w) => !["done", "dropped"].includes(w.state);
const owner = (w, who) => w.env === who.env && w.thread === who.thread;
const prefix = (a, b) => a === b || a.startsWith(b + "/");
const intersects = (a, b) => a.some((x) => b.some((y) => prefix(x, y) || prefix(y, x)));
function scopes(values) {
  if (!Array.isArray(values) || !values.length || values.length > 32)
    throw Error("Supply 1–32 scopes");
  return [
    ...new Set(
      values.map((value) => {
        if (
          typeof value !== "string" ||
          value.length > 200 ||
          !/^[a-z0-9][\w.-]*(\/[a-z0-9][\w.-]*)+$/i.test(value)
        )
          throw Error("Use slash-separated resource paths");
        return value
          .toLowerCase()
          .replace(
            /\/(rotating-categories|calendar-reward-multipliers|reward-multipliers-calendar)(?=\/|$)/g,
            "/reward-calendar",
          );
      }),
    ),
  ].sort();
}

function words(s) {
  return new Set(
    s
      .toLowerCase()
      .replace(
        /rotating categor(y|ies)|quarterly bonus(es)?|calendar reward multipliers?/g,
        "reward calendar",
      )
      .match(/[a-z0-9]+/g)
      ?.filter(
        (x) =>
          !["the", "and", "for", "fix", "change", "update", "add", "to", "in", "on", "a"].includes(
            x,
          ),
      ),
  );
}

function similar(a, b) {
  const x = words(a),
    y = words(b);
  const common = [...x].filter((k) => y.has(k)).length;
  return (
    a.toLowerCase() === b.toLowerCase() ||
    (common >= 2 && common >= 0.65 * Math.min(x.size, y.size))
  );
}

function line(value, max) {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value))
    throw Error("Expected a short team-safe line");
  return value.trim();
}

// A single writer serializes all requests. Commit scope reservations before crossing
// into the Board SDK. A restart retries pending transitions with the same operation id.
export function coordinator(dir, locate, notify, clock = Date.now, config) {
  const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, "index.sqlite"));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS work(id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY, who TEXT, request TEXT, result TEXT, at INTEGER);
    CREATE TABLE IF NOT EXISTS wakes(id TEXT PRIMARY KEY, work TEXT, who TEXT, attempts INTEGER DEFAULT 0);`);
  const backend = local({ dir });
  const internal = board({ backend });
  const shared = config?.inspector && sharedBoard(dir, config);
  if (
    !shared &&
    db.prepare("SELECT 1 FROM work WHERE json_extract(body, '$.generation') IS NOT NULL").get()
  )
    throw Error("Shared board configuration required");
  const rows = () =>
    db
      .prepare("SELECT body FROM work")
      .all()
      .map((r) => JSON.parse(r.body));
  const save = (w) =>
    db.prepare("INSERT OR REPLACE INTO work VALUES(?,?)").run(w.id, JSON.stringify(w));
  function transaction(write) {
    db.exec("BEGIN IMMEDIATE");
    try {
      write();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const view = (w, who) => {
    const mine = owner(w, who);
    const base = {
      id: w.id,
      state: w.pending ? "syncing" : w.state,
      mine,
      updatedAt: new Date(w.at).toISOString(),
    };
    if (w.private && !mine) return { ...base, private: true };
    return {
      ...base,
      private: w.private,
      title: w.title,
      ...(w.machine ? { machine: w.machine, channel: w.channel } : {}),
      scopes: w.scopes,
      ...(w.note ? { note: w.note } : {}),
      owner: `t3-thread://v2/${w.env}/${w.thread}`,
      followers: w.followers.length,
    };
  };

  async function sync(w) {
    const op = w.pending;
    const publish = shared && !w.private;
    const machine = publish && shared.routes.machine(w.env);
    if (publish && w.machine !== machine) {
      if (w.generation && w.task) {
        const previous = await shared.team.thread(w.task);
        if (previous.message.task.state !== "canceled")
          await shared.team.tasks.cancel(w.task, "Transferred to " + machine);
      }
      w.machine = machine;
      w.channel ??= shared.routes.channel(w);
      w.generation = crypto.randomUUID();
      w.importing = !op;
      delete w.task;
      delete w.claim;
      save(w);
    }
    const team = publish ? shared.team.as(machine) : internal;
    if (publish && !w.task) {
      w.task = await shared.create(w);
      save(w);
    } else if (!w.task) {
      const { task } = await team.tasks.create("work", { id: w.id, text: w.title, noSync: true });
      w.task = task.id;
      save(w);
    }
    // The local SDK loses its expiry timer during downtime. A stored "claimed"
    // task can already be reclaimable, even while its old token cannot renew.
    const task = (await team.thread(w.task)).message.task;
    const state =
      task.state === "claimed" && Date.parse(task.claim.until) <= Date.now()
        ? "expired"
        : task.state;
    if (op || w.importing)
      await team.reply(w.task, {
        id: op ?? "import-" + w.generation,
        text: w.state + " · " + (w.note || w.title),
        noSync: true,
      });
    let claim = w.claim && team.tasks.held(w.task, w.claim);
    if (w.state === "dropped") {
      if (state !== "canceled") await team.tasks.cancel(w.task, w.note);
    } else if (w.state === "waiting" || w.state === "interrupted") {
      if (state === "claimed" && claim) await claim.block(w.state);
      else if (state === "expired")
        await (await team.tasks.claim(w.task, { lease: 300 })).block(w.state);
      else if (state === "ready") await team.tasks.block(w.task, w.state);
      else if (state !== "blocked") throw Error("Lease transition pending");
    } else if (state !== "completed") {
      if (state === "blocked") await team.tasks.unblock(w.task);
      const held =
        state === "claimed" && claim
          ? await claim.renew(300)
          : await team.tasks.claim(w.task, { lease: 300 });
      w.claim = { epoch: held.epoch, token: held.token };
      save(w);
      if (w.state === "done") await held.complete(w.note);
    } else if (w.state !== "done") throw Error("Unexpected terminal task");
    if (w.state !== "active") delete w.claim;
    delete w.importing;
    delete w.pending;
    transaction(() => {
      save(w);
      if (op && !open(w)) {
        for (const follower of w.followers)
          db.prepare("INSERT OR IGNORE INTO wakes(id,work,who) VALUES(?,?,?)").run(
            w.id + "-" + w.followers.indexOf(follower),
            w.id,
            JSON.stringify(follower),
          );
      }
    });
  }

  // A move continues the same reservation, even for waiting or private work.
  // Persist the new owner before touching the SDK so reconciliation can retry.
  async function refreshOwner(w) {
    // Keep the stored conflict available to callers when its host is offline.
    // Only a verified inactive owner permits takeover. SDK write errors still propagate.
    const current = await locate(w).catch(() => null);
    if (!current) return "unknown";
    if (!owner(w, current)) {
      w.env = current.env;
      w.thread = current.thread;
      w.followers = w.followers.filter((f) => !owner(f, current));
      if (w.state === "interrupted") w.state = "active";
      w.at = clock();
      w.pending = crypto.randomUUID();
      save(w);
      await sync(w);
      return "moved";
    }
    return current.active ? "active" : "inactive";
  }

  // Only verified moves confer membership. A temporarily unreachable subscriber
  // keeps its original address and can still receive a retried close notice.
  async function refreshFollower(w, who) {
    if (w.followers.some((f) => owner(f, who))) return true;
    if (!w.followers.length) return false;
    // Bound the entire search, including repeated moves and connection setup.
    // A matched address must not wait for an unrelated slow peer.
    const stop = new AbortController();
    const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(12000)]);
    const expired = new Promise((resolve) => {
      signal.addEventListener("abort", () => resolve(-1), { once: true });
    });
    const checks = w.followers.map(async (follower, index) => {
      const current = await locate(follower, signal);
      if (!owner(current, who)) throw Error("Different follower");
      return index;
    });
    const index = await Promise.race([Promise.any(checks).catch(() => -1), expired]);
    stop.abort();
    if (index === -1) return false;
    w.followers[index] = who;
    return true;
  }

  async function deliver(wake) {
    const from = JSON.parse(wake.who);
    const { env, thread, route } = await locate(from);
    const to = { env, thread };
    const w = JSON.parse(db.prepare("SELECT body FROM work WHERE id=?").get(wake.work).body);
    if (owner(w, to)) return;
    if (!owner(from, to)) {
      w.followers = w.followers.filter((f) => !owner(f, from));
      // A later address on this path owns the notice, even if it has already
      // received it and moved again while the earlier address was offline.
      if (w.followers.some((f) => (route ?? [to]).some((hop) => owner(f, hop)))) {
        save(w);
        return;
      }
      w.followers.push(to);
      transaction(() => {
        save(w);
        db.prepare("UPDATE wakes SET who=? WHERE id=?").run(JSON.stringify(to), wake.id);
      });
    }
    await notify(to, wake.work, wake.id);
  }

  async function run(env, req) {
    const { id, threadId: thread, tool, args: a } = req;
    if (
      typeof id !== "string" ||
      typeof thread !== "string" ||
      !/^[a-f0-9-]{36}$/.test(id) ||
      !/^[\w:%.-]{1,250}$/.test(thread) ||
      !a ||
      typeof a !== "object"
    )
      throw Error("Invalid request");
    const who = { env, thread },
      key = JSON.stringify(who),
      request = JSON.stringify(req);
    if (request.length > 12000) throw Error("Request too large");
    const caller = await locate(who);
    if (!caller.active || !owner(caller, who)) throw Error("No active T3 run for this thread");
    const receipt = db.prepare("SELECT * FROM receipts WHERE id=?").get(id);
    if (receipt) {
      if (receipt.who !== key || receipt.request !== request) throw Error("Request id reused");
      const result = JSON.parse(receipt.result);
      if (result.decision === "acquired" || result.decision === "updated") {
        const current = rows().find((x) => x.id === result.item.id);
        if (
          !current ||
          !owner(current, who) ||
          current.pending ||
          current.state !== result.item.state
        )
          throw Error("Claim changed. Check Board again.");
      }
      return result;
    }
    const all = rows().sort((x, y) => y.at - x.at);
    const list = all.filter((w) => open(w) || w.pending);
    const show = (w) => view(w, who);
    const get = () => all.find((w) => w.id === a.id);
    let w = get(),
      decision;
    if (
      w &&
      open(w) &&
      !w.pending &&
      !owner(w, who) &&
      ["board_update", "board_finish", "board_join"].includes(tool)
    ) {
      await refreshOwner(w);
    }
    if (tool === "board_search") {
      const terms = words(String(a.query ?? ""));
      if (w?.private && !a.mine && !owner(w, who)) await refreshFollower(w, who);
      const matches = (a.id || a.history ? all : list).filter(
        (item) =>
          (!a.id || item.id === a.id) &&
          (!item.private || owner(item, who) || item.followers.some((f) => owner(f, who))) &&
          (!a.mine || owner(item, who)) &&
          [...terms].every((t) => JSON.stringify(show(item)).toLowerCase().includes(t)),
      );
      const start = Number.isSafeInteger(a.offset) && a.offset > 0 ? a.offset : 0;
      const items = matches.slice(start, start + 10).map(show);
      if (shared) {
        for (const item of items) {
          const work = all.find((x) => x.id === item.id);
          if (!work.generation || !work.task) continue;
          const { replies } = await shared.team.thread(work.task);
          const comments = replies.filter(
            (r) => r.by.principal === "t3:user:inspector" && !r.deleted,
          );
          if (comments.length) item.comments = comments.slice(-3).map((r) => r.text.slice(0, 500));
        }
      }
      return {
        items,
        ...(shared && !a.id && !a.mine && !start
          ? {
              inspectorTasks: (await shared.inbox())
                .filter((task) =>
                  [...terms].every((term) => JSON.stringify(task).toLowerCase().includes(term)),
                )
                .slice(0, 10),
            }
          : {}),
        next: matches.length > start + 10 ? start + 10 : null,
      };
    }
    if (tool === "board_begin") {
      if (a.private !== undefined && typeof a.private !== "boolean")
        throw Error("Expected a boolean");
      const title = line(a.title, 180),
        targets = scopes(a.scopes);
      const conflicts = list.filter((x) => intersects(x.scopes, targets));
      const exact = conflicts.find((x) => targets.every((s) => x.scopes.some((t) => prefix(s, t))));
      const ownerStatus =
        exact && !exact.pending && !owner(exact, who) ? await refreshOwner(exact) : undefined;
      if (
        exact &&
        (owner(exact, who) || a.takeover === exact.id) &&
        a.private !== undefined &&
        a.private !== exact.private
      ) {
        throw Error("Visibility mismatch. Existing work keeps its original visibility.");
      }
      if (exact && owner(exact, who) && !exact.pending) {
        w = exact;
      } else if (
        exact &&
        a.takeover === exact.id &&
        exact.state === "interrupted" &&
        !exact.pending &&
        targets.length === exact.scopes.length &&
        targets.every((x) => exact.scopes.includes(x)) &&
        !exact.private &&
        ownerStatus === "inactive"
      ) {
        w = exact;
        w.followers = w.followers.filter((f) => !owner(f, who));
        Object.assign(w, who, { note: "Resumed after interruption" });
      } else if (conflicts.length) {
        return { decision: exact ? "existing" : "overlap", items: conflicts.map(show) };
      } else {
        const candidates = list.filter(
          (x) =>
            !x.private &&
            similar(x.title, title) &&
            !(Array.isArray(a.distinctFrom) && a.distinctFrom.includes(x.id)),
        );
        if (candidates.length) return { decision: "possible", items: candidates.map(show) };
        w = {
          id: crypto.randomUUID(),
          ...who,
          title,
          scopes: targets,
          followers: [],
          private: a.private === true,
        };
      }
      w.state = "active";
      decision = "acquired";
    } else {
      if (!w || !open(w) || w.pending) throw Error("No open work available for that id");
      if (tool === "board_join") {
        if (!owner(w, who)) {
          if (!(await refreshFollower(w, who))) {
            if (w.followers.length >= 100) throw Error("Too many followers");
            w.followers.push(who);
          }
          save(w);
        }
        return { decision: "joined", item: show(w) };
      }
      if (!owner(w, who)) throw Error("Only the owner can change work");
      if (
        (a.dropped !== undefined && typeof a.dropped !== "boolean") ||
        (a.waiting !== undefined && typeof a.waiting !== "boolean")
      )
        throw Error("Expected a boolean");
      if (tool === "board_update") {
        if (a.scopes !== undefined) {
          const expanded = scopes([...new Set([...w.scopes, ...scopes(a.scopes)])]);
          const other = list.filter((x) => x.id !== w.id && intersects(x.scopes, expanded));
          if (other.length) return { decision: "overlap", items: other.map(show) };
          w.scopes = expanded;
        }
        if (w.state === "interrupted") throw Error("Resume with board_begin first");
        w.state = a.waiting ? "waiting" : "active";
        decision = "updated";
      } else if (tool === "board_finish") {
        w.state = a.dropped ? "dropped" : "done";
        decision = w.state;
      } else throw Error("Unknown tool");
      w.note = line(a.note, 500);
    }
    w.at = clock();
    w.pending = crypto.randomUUID();
    save(w);
    await sync(w);
    const result = { decision, item: show(w) };
    db.prepare("INSERT INTO receipts VALUES(?,?,?,?,?)").run(
      id,
      key,
      request,
      JSON.stringify(result),
      clock(),
    );
    return result;
  }

  async function maintain() {
    db.prepare("DELETE FROM receipts WHERE at<?").run(clock() - 86400000);
    for (const w of rows()) {
      try {
        if (w.pending || (shared && !w.private && (!w.generation || w.importing))) await sync(w);
        else if (open(w)) {
          const status = await refreshOwner(w);
          if (status === "moved" || w.state !== "active") continue;
          if (status === "inactive" && clock() - w.at > 300000) {
            w.state = "interrupted";
            w.pending = crypto.randomUUID();
            save(w);
          }
          await sync(w);
        }
      } catch {
        console.warn("Board reconciliation pending", w.id);
      }
    }
    for (const wake of db.prepare("SELECT * FROM wakes ORDER BY attempts LIMIT 12").all()) {
      try {
        await deliver(wake);
        db.prepare("DELETE FROM wakes WHERE id=?").run(wake.id);
      } catch {
        db.prepare("UPDATE wakes SET attempts=attempts+1 WHERE id=?").run(wake.id);
        console.warn("Board notification pending", wake.work);
      }
    }
  }
  let tail = Promise.resolve();
  const serial =
    (fn) =>
    (...args) => {
      const result = tail.then(() => fn(...args));
      tail = result.catch(() => {});
      return result;
    };
  return {
    inspect: shared?.inspect,
    seed: serial(async () => {
      if (!shared) return;
      await shared.seed();
      for (const w of rows()) {
        if (!w.private && (!w.generation || w.importing)) await sync(w);
      }
    }),
    run: serial(run),
    maintain: serial(maintain),
    close: serial(async () => {
      await shared?.close();
      await backend.close();
      db.close();
    }),
  };
}
