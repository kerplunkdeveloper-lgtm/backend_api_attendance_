const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// An in-memory organization stands in for the database.
const store = { hrAccess: {} };
const databasePath = require.resolve("../src/config/database");
require.cache[databasePath] = {
  id: databasePath,
  filename: databasePath,
  loaded: true,
  exports: {
    organization: {
      findUnique: async () => ({ hrAccess: store.hrAccess, name: "Acme", address: "1 Road", logoUrl: null }),
      update: async ({ data }) => { store.hrAccess = data.hrAccess; return {}; },
    },
    attendancePolicy: { findUnique: async () => ({ weeklyOffDays: "0" }) },
    shift: { findFirst: async () => null },
  },
};
void path;
const service = require("../src/services/offer-template.service");

const reset = (hrAccess = {}) => { store.hrAccess = hrAccess; };
const ids = (data) => data.items.map((item) => item.id);

test("a company with only the legacy template sees one default template", async () => {
  reset({ OFFER_LETTER_TEMPLATE: { title: "LEGACY TITLE" } });
  const data = await service.list("org-1");
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].isDefault, true);
  assert.equal(data.items[0].template.title, "LEGACY TITLE");
});

test("creating, duplicating and renaming keep the legacy key mirrored to the default template", async () => {
  reset({});
  const created = await service.create("org-1", { name: "Intern offer" });
  assert.equal(created.items.length, 2);
  const copy = await service.create("org-1", { fromId: created.id });
  assert.equal(copy.items.find((item) => item.id === copy.id).name, "Intern offer (copy)");

  await service.update("org-1", created.id, { name: "Internship letter", template: { title: "INTERN", layout: "CUSTOM", blocks: [{ type: "paragraph", text: "Hello" }] } });
  // Not the default yet: the legacy key (what offers are made from) is unchanged.
  assert.notEqual(store.hrAccess.OFFER_LETTER_TEMPLATE.title, "INTERN");
  await service.setDefault("org-1", created.id);
  assert.equal(store.hrAccess.OFFER_LETTER_TEMPLATE.title, "INTERN");
  assert.equal(store.hrAccess.OFFER_LETTER_TEMPLATE.layout, "CUSTOM");
  assert.equal(store.hrAccess.OFFER_LETTER_TEMPLATES.defaultId, created.id);
});

test("the editor cannot change stored images or PDFs", async () => {
  reset({ OFFER_LETTER_TEMPLATES: { defaultId: "default", items: [{ id: "default", name: "Main", template: { headerImageUrl: "s3://bucket/org/header.png", pdf: { provider: "s3", key: "org/form.pdf", fileName: "form.pdf" } } }] } });
  await service.update("org-1", "default", { template: { headerImageUrl: "https://evil.example/x.png", pdf: null, letterheadPdf: { provider: "s3", key: "other-org/secret.pdf" }, title: "Changed" } });
  const saved = store.hrAccess.OFFER_LETTER_TEMPLATES.items[0].template;
  assert.equal(saved.headerImageUrl, "s3://bucket/org/header.png");
  assert.equal(saved.pdf.key, "org/form.pdf");
  assert.equal(saved.letterheadPdf, null);
  assert.equal(saved.title, "Changed");
});

test("the default template cannot be deleted and at least one template remains", async () => {
  reset({});
  await assert.rejects(() => service.remove("org-1", "default"), /at least one|another template/i);
  const created = await service.create("org-1", { name: "Second" });
  await assert.rejects(() => service.remove("org-1", "default"), /another template as the default/i);
  const after = await service.remove("org-1", created.id);
  assert.deepEqual(ids(after), ["default"]);
  await assert.rejects(() => service.update("org-1", "missing-id", { name: "x" }), /not found/i);
});

test("a company can keep up to ten templates", async () => {
  reset({});
  for (let i = 0; i < 9; i += 1) await service.create("org-1", { name: `T${i}` });
  await assert.rejects(() => service.create("org-1", { name: "One too many" }), /up to 10/);
});

test("preview renders a PDF from an unsaved draft without saving it", async () => {
  reset({});
  const before = JSON.stringify(store.hrAccess);
  const pdf = await service.preview("org-1", "default", { layout: "CUSTOM", title: "Draft title", blocks: [{ type: "paragraph", text: "Dear {{candidateName}}" }] });
  assert.equal(pdf.subarray(0, 5).toString(), "%PDF-");
  assert.equal(JSON.stringify(store.hrAccess), before);
});
