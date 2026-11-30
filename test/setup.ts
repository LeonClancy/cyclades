// Test fixtures serve on loopback, including when tests inherit a managed proxy.
const loopback = "127.0.0.1,localhost,::1";
const { NO_PROXY, no_proxy } = process.env;
process.env.NO_PROXY = [NO_PROXY || no_proxy, loopback]
  .filter(Boolean)
  .join(",");
process.env.no_proxy = [no_proxy || NO_PROXY, loopback]
  .filter(Boolean)
  .join(",");
