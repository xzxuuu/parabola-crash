const configuredUrl = process.env.NEXT_PUBLIC_ENGINE_URL?.replace(/\/$/, "") || "";
export const engineUrl = configuredUrl ||
  (process.env.NODE_ENV === "development" ? "http://localhost:8787" : "");
