/**
 * The page's half of what it and the `ui` part say to each other
 * (`src/ui/frame.ts`): a request is answered once, with its value or with
 * the sentence that refuses it.
 */
import type { Json } from "@devhub/api";
import type { FrameEvent, Response } from "../ui/frame.js";

/** A request refused: its message is a sentence for the person. Any other error is a fault of this page. */
export class Refusal extends Error {}

const waiting = new Map<number, { resolve(value: Json): void; reject(error: Error): void }>();
let next = 1;

export function ask(op: string, args: Readonly<Record<string, Json>> = {}): Promise<Json> {
  const id = next++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    devhub.post({ type: "request", id, op, args });
  });
}

/** `told` hears what the part says without being asked. */
export function listen(told: (event: FrameEvent) => void): void {
  devhub.onMessage((message: Response | FrameEvent) => {
    if (message.type !== "response") {
      told(message);
      return;
    }
    const one = waiting.get(message.id);
    if (one === undefined) throw new Error(`an answer to no request: ${String(message.id)}`);
    waiting.delete(message.id);
    if ("error" in message) one.reject(new Refusal(message.error));
    else one.resolve(message.value);
  });
}
