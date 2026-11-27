export function decodeFrame(frame: unknown) {
  if (typeof frame !== "string") return { ok: false } as const;
  try {
    const value: unknown = JSON.parse(frame);
    return { ok: true, value } as const;
  } catch (error) {
    if (error instanceof SyntaxError) return { ok: false } as const;
    throw error;
  }
}
