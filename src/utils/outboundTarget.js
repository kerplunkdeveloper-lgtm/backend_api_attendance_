// Where an outbound request may connect. Webhook URLs come from tenants, so the
// address is checked at connect time: a name can resolve to anything, and can
// change between validation and delivery (DNS rebinding).
const dns = require("node:dns");
const net = require("node:net");

const blocked = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
]) blocked.addSubnet(address, prefix, "ipv4");
// IPv4-mapped IPv6 addresses are matched against the IPv4 rules above by BlockList.
for (const [address, prefix] of [
  ["::", 96], ["64:ff9b::", 96], ["100::", 64], ["2001:db8::", 32], ["2002::", 16],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
]) blocked.addSubnet(address, prefix, "ipv6");

const stripBrackets = (hostname) => String(hostname).replace(/^\[|\]$/g, "");

const isBlockedAddress = (address) => {
  const family = net.isIP(address);
  return family === 0 || blocked.check(address, family === 6 ? "ipv6" : "ipv4");
};

/** A hostname that is private on its face, without any DNS lookup. */
const isPrivateHostname = (hostname) => {
  const host = stripBrackets(hostname).toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  return net.isIP(host) !== 0 && isBlockedAddress(host);
};

/** dns.lookup that fails when any answer is private, so the socket only ever gets a public address. */
const publicLookup = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(({ address }) => isBlockedAddress(address))) {
      return callback(new Error("Delivery target is a private address"));
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
};

module.exports = { isBlockedAddress, isPrivateHostname, publicLookup, stripBrackets };
