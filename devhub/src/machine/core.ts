/**
 * The core, `review-relay attach`, as a child of this part: JSON lines on
 * its stdio carrying the core's HTTP API (`docs/architecture.md`, "The
 * boundary"). `std/exec` cannot carry it (its stdin is written once and
 * closed), so the child is Node's.
 *
 * - The core of this machine's platform, from the extension's own
 *   directory: `bin/<os>-<arch>/review-relay` (`programOf`).
 * - Started on the first request, once; requests wait for `attached`.
 *   Answers are matched by id (the core answers concurrently).
 * - A status other than 2xx rejects with the core's sentence (`CoreError`).
 * - When it ends (an `error` line, then its exit; or a crash) every request
 *   waiting rejects with why, and the next request starts it again.
 * - `close()` closes its stdin, which ends it (and the review it runs).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Sentence, SessionAnswer } from "./protocol.js";
import { said } from "./sentences.js";

/** A refusal or failure the core answered, with its HTTP status. */
export class CoreError extends Error {
  override readonly name = "CoreError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The core's executable for this machine, in the extension's directory. */
export function programOf(
  directory: string,
  platform: string,
  arch: string,
): string {
  const os = platform === "darwin" || platform === "linux" ? platform : undefined;
  const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
  if (os === undefined || cpu === undefined) {
    throw new Error(
      `review-relay ships its core for darwin and linux on amd64 and arm64, not ${platform}-${arch}`,
    );
  }
  return join(directory, "bin", `${os}-${cpu}`, "review-relay");
}

export interface CorePorts {
  readonly program: string;
  /** The Workspace's folder: the core reviews the git work tree it is in. */
  readonly folder: string;
  /** A core event (`state`: read again; `navigate`). */
  readonly onEvent: (name: string, data: unknown) => void;
  readonly log: { info(text: string): void; error(text: string): void };
}

interface Waiting {
  resolve(body: unknown): void;
  reject(error: Error): void;
}

interface Running {
  readonly child: ChildProcess;
  readonly attached: Promise<SessionAnswer>;
  readonly waiting: Map<number, Waiting>;
}

const STDERR_LINES = 20;

export class Core {
  readonly #ports: CorePorts;
  #running: Running | undefined;
  #nextId = 1;

  constructor(ports: CorePorts) {
    this.#ports = ports;
  }

  /** The review the core attached to (starting it when needed). */
  session(): Promise<SessionAnswer> {
    return this.#start().attached;
  }

  /** One request of the core's API; its JSON body when the status is 2xx. */
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const running = this.#start();
    await running.attached;
    if (this.#running !== running) {
      throw new Error("review-relay's core ended before the request was sent");
    }
    const id = this.#nextId++;
    const answer = new Promise<unknown>((resolve, reject) =>
      running.waiting.set(id, { resolve, reject }),
    );
    running.child.stdin?.write(
      `${JSON.stringify({ id, method, path, ...(body === undefined ? {} : { body }) })}\n`,
    );
    return answer;
  }

  /** Ends the core: its stdin closed, the review it runs ends with it. */
  close(): void {
    const running = this.#running;
    this.#running = undefined;
    running?.child.stdin?.end();
  }

  #start(): Running {
    if (this.#running !== undefined) return this.#running;
    const { program, folder, log } = this.#ports;
    const child = spawn(program, ["attach", "--workspace", folder], {
      cwd: folder,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const waiting = new Map<number, Waiting>();
    const stderr: string[] = [];
    let ended: string | undefined;
    let attach!: { resolve(s: SessionAnswer): void; reject(e: Error): void };
    const attached = new Promise<SessionAnswer>((resolve, reject) => {
      attach = { resolve, reject };
    });
    // A request that is not awaited (session() alone) must not be unhandled.
    attached.catch(() => undefined);
    const running: Running = { child, attached, waiting };
    this.#running = running;

    const end = (why: string): void => {
      if (ended !== undefined) return;
      ended = why;
      if (this.#running === running) this.#running = undefined;
      const error = new Error(why);
      attach.reject(error);
      for (const one of waiting.values()) one.reject(error);
      waiting.clear();
    };

    child.on("error", (error) =>
      end(`review-relay's core (${program}) could not be started: ${error.message}`),
    );
    child.on("exit", (code, signal) => {
      const tail = stderr.length > 0 ? `: ${stderr.join(" / ")}` : "";
      const how = signal !== null ? `was killed by ${signal}` : `exited with code ${String(code)}`;
      if (ended === undefined && this.#running === running) {
        log.error(`review-relay's core ${how}${tail}`);
      }
      end(`review-relay's core ${how}${tail}`);
    });
    child.stdin?.on("error", () => {
      // EPIPE when it has gone: its exit says why.
    });
    createInterface({ input: child.stderr! }).on("line", (line) => {
      if (line.trim() === "") return;
      stderr.push(line);
      if (stderr.length > STDERR_LINES) stderr.shift();
    });
    createInterface({ input: child.stdout! }).on("line", (line) => {
      if (line.trim() === "") return;
      let message: {
        type?: unknown;
        id?: unknown;
        status?: unknown;
        body?: unknown;
        name?: unknown;
        data?: unknown;
        message?: unknown;
        root?: unknown;
        owner?: unknown;
      };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        log.error(`review-relay's core wrote a line that is not JSON: ${line}`);
        return;
      }
      switch (message.type) {
        case "attached":
          if (typeof message.root !== "string") {
            log.error(`review-relay's core attached with no root: ${line}`);
            return;
          }
          log.info(
            `the core ${message.owner === true ? "runs" : "joined"} the review of ${message.root}`,
          );
          attach.resolve({ root: message.root, owner: message.owner === true });
          return;
        case "response": {
          const id = typeof message.id === "number" ? message.id : NaN;
          const one = waiting.get(id);
          if (one === undefined) {
            log.error(`review-relay's core answered a request it was not asked: ${line}`);
            return;
          }
          waiting.delete(id);
          const status = typeof message.status === "number" ? message.status : 0;
          if (status >= 200 && status < 300) {
            one.resolve(message.body ?? null);
          } else {
            const body = message.body as { error?: unknown; sentence?: Sentence } | null;
            const error = body?.sentence === undefined ? body?.error : said(body.sentence);
            one.reject(
              new CoreError(
                status,
                typeof error === "string" ? error : `review-relay's core answered ${String(status)}`,
              ),
            );
          }
          return;
        }
        case "event":
          this.#ports.onEvent(String(message.name), message.data);
          return;
        case "error":
          end(
            `review-relay's core: ${typeof message.message === "string" ? message.message : line}`,
          );
          log.error(`review-relay's core: ${String(message.message)}`);
          return;
        default:
          log.error(`review-relay's core wrote a line of no known type: ${line}`);
      }
    });
    return running;
  }
}
