import { expect, test } from "bun:test";
import {
  escapeHtml,
  isSafeWriteOrigin,
  isSessionValid,
  parseCookie,
} from "./auth";

test("sessions expire exactly at the deadline and cookie names match literally", () => {
  expect(isSessionValid(1000, 999)).toBe(true);
  expect(isSessionValid(1000, 1000)).toBe(false);
  expect(
    parseCookie("other_session=bad; session=good; next=1", "session"),
  ).toBe("good");
  expect(parseCookie("session=one; session=two", "session")).toBeUndefined();
  expect(parseCookie("other_session=good", "session")).toBeUndefined();
  expect(parseCookie(null, "session")).toBeUndefined();
});

test("writes only accept same-origin browser requests and allow non-browser clients", () => {
  const host = "127.0.0.1:7822";
  expect(isSafeWriteOrigin(`http://${host}`, host, "same-origin")).toBe(true);
  expect(isSafeWriteOrigin(`https://${host}`, host, "none")).toBe(true);
  expect(isSafeWriteOrigin(null, host, null)).toBe(true);
  expect(isSafeWriteOrigin(null, null, null)).toBe(false);
  expect(isSafeWriteOrigin("null", host, null)).toBe(false);
  expect(isSafeWriteOrigin("http://127.0.0.1:7823", host, null)).toBe(false);
  expect(isSafeWriteOrigin(`https://${host}`, host, "same-site")).toBe(false);
  expect(isSafeWriteOrigin(null, host, "cross-site")).toBe(false);
});

test("HTML escaping treats markup and quoted attributes as text", () => {
  expect(escapeHtml('<img title="\'&">')).toBe(
    "&lt;img title=&quot;&#39;&amp;&quot;&gt;",
  );
});
