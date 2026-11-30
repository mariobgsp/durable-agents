/** Shared newline-JSON IPC client: harness, bench and scenarios talk to the daemon over it. */
import { connect } from "node:net";

export function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

export class Ipc {
  constructor(socket) {
    this.socket = socket;
    this.buffer = "";
    this.nextId = 1;
    this.pending = new Map();
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      this.buffer += chunk;
      // Compact the buffer once per chunk instead of per line: per-line slicing copies the whole
      // remainder each time, which is quadratic on large transcripts arriving in one chunk.
      let index;
      let start = 0;
      const raws = [];
      while ((index = this.buffer.indexOf("\n", start)) >= 0) {
        raws.push(this.buffer.slice(start, index).trim());
        start = index + 1;
      }
      if (start > 0) this.buffer = this.buffer.slice(start);
      for (const raw of raws) {
        if (!raw) continue;
        let frame;
        try {
          frame = JSON.parse(raw);
        } catch {
          continue;
        }
        if (frame.event) continue;
        const pending = this.pending.get(String(frame.id));
        if (!pending) continue;
        this.pending.delete(String(frame.id));
        if (frame.ok) pending.resolve(frame.result);
        else pending.reject(new Error(frame.error?.message ?? "ipc error"));
      }
    });
  }
  static async connect(path, timeoutMs = 20_000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        const socket = connect(path);
        await new Promise((done, fail) => {
          socket.once("connect", done);
          socket.once("error", fail);
        });
        return new Ipc(socket);
      } catch (error) {
        if (Date.now() > deadline) throw error;
        await sleep(150);
      }
    }
  }
  request(method, params = {}) {
    const id = String(this.nextId++);
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.socket.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }
  close() {
    this.socket.destroy();
  }
}
