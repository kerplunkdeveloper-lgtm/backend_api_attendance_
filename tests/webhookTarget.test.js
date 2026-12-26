// No request leaves this machine: DNS is stubbed and the only server listens on loopback.
const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const dns = require("node:dns");
const http = require("node:http");
const { isBlockedAddress, isPrivateHostname, publicLookup } = require("../src/utils/outboundTarget");
const { validateUrl, postToTarget } = require("../src/services/webhook.service");

const realLookup = dns.lookup;
const realEnv = process.env.NODE_ENV;
const lookupAnswering = (...addresses) => {
  dns.lookup = (_host, _options, callback) => callback(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })));
};
const lookup = (options = {}) =>
  new Promise((resolve, reject) => publicLookup("hooks.example", options, (error, address) => (error ? reject(error) : resolve(address))));

afterEach(() => {
  dns.lookup = realLookup;
  process.env.NODE_ENV = realEnv;
});

describe("outbound webhook targets", () => {
  it("treats private, loopback, link-local and mapped addresses as blocked", () => {
    for (const address of ["127.0.0.1", "10.1.2.3", "172.31.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
      "::1", "::", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "not-an-address"]) {
      assert.equal(isBlockedAddress(address), true, address);
    }
    for (const address of ["8.8.8.8", "93.184.216.34", "2606:4700:4700::1111"]) assert.equal(isBlockedAddress(address), false, address);
    assert.equal(isPrivateHostname("fcbarcelona.example"), false);
    assert.equal(isPrivateHostname("[fd00::1]"), true);
  });

  it("refuses a public name that resolves to a private address", async () => {
    lookupAnswering("10.0.0.5");
    await assert.rejects(() => lookup(), /private address/);
    lookupAnswering("93.184.216.34", "127.0.0.1");
    await assert.rejects(() => lookup({ all: true }), /private address/);
    lookupAnswering("93.184.216.34");
    assert.equal(await lookup(), "93.184.216.34");
  });

  it("applies the check when the socket is opened", async () => {
    lookupAnswering("192.168.0.10");
    await assert.rejects(() => postToTarget("https://hooks.example/in", { headers: {}, body: "{}" }), /private address/);
  });

  it("rejects private URLs when saved and delivered, in any spelling", async () => {
    process.env.NODE_ENV = "production";
    for (const url of ["https://localhost/x", "https://2130706433/x", "https://0x7f.0.0.1/x", "https://[::ffff:127.0.0.1]/x", "https://169.254.169.254/x"]) {
      assert.throws(() => validateUrl(url), /private or loopback/, url);
      await assert.rejects(() => postToTarget(url, { headers: {}, body: "{}" }), /private address/, url);
    }
    assert.throws(() => validateUrl("http://hooks.example/x"), /HTTPS/);
    assert.equal(validateUrl("https://hooks.example/x"), "https://hooks.example/x");
  });

  it("does not follow a redirect", async () => {
    process.env.NODE_ENV = "development";
    let hits = 0;
    const server = http.createServer((req, res) => {
      hits += 1;
      res.writeHead(302, { location: "/elsewhere" }).end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const response = await postToTarget(`http://127.0.0.1:${server.address().port}/in`, { headers: {}, body: "{}" });
      assert.deepEqual(response, { status: 302, ok: false });
      assert.equal(hits, 1);
    } finally {
      server.close();
    }
  });
});
