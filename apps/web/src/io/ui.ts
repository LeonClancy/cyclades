export const assets: ReadonlyMap<
  string,
  { file: ReturnType<typeof Bun.file>; type: string }
> = new Map([
  [
    "/",
    {
      file: Bun.file(new URL("./index.html", import.meta.url)),
      type: "text/html; charset=utf-8",
    },
  ],
  [
    "/app.css",
    {
      file: Bun.file(new URL("./app.css", import.meta.url)),
      type: "text/css; charset=utf-8",
    },
  ],
  [
    "/app.js",
    {
      file: Bun.file(new URL("./app.js", import.meta.url)),
      type: "text/javascript; charset=utf-8",
    },
  ],
]);
