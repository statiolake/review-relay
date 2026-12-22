/** What DevHub gives a web frame (`docs/extensions.md` of DevHub, "Web frames"). */
declare const devhub: {
  post(message: unknown): void;
  onMessage(listener: (message: never) => void): void;
};
