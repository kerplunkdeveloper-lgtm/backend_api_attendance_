const test = require("node:test");
const assert = require("node:assert/strict");
const { installModule, mockPrisma } = require("./helpers/mockPrisma");

const store = { hrAccess: {} };
mockPrisma({
  organization: {
    findUnique: async () => ({ hrAccess: store.hrAccess }),
    update: async ({ data }) => {
      store.hrAccess = data.hrAccess;
      return { id: "org-1", hrAccess: store.hrAccess };
    },
  },
});

installModule(require.resolve("../src/config/s3"), {
  uploadBuffer: async () => ({ bucket: "test-bucket", key: "org-1/celebration.png", bytes: 4 }),
  getFileContent: async () => ({ contentType: "image/png", buffer: Buffer.from("test") }),
  deleteObject: async () => {},
});
installModule(require.resolve("../src/services/storage-quota.service"), {
  assertStorageAvailable: async () => {},
  addStorageObject: async () => {},
  removeStorageObject: async () => {},
});
installModule(require.resolve("../src/middleware/upload.middleware"), {
  assertRealImage: () => {},
});

const orgService = require("../src/services/org.service");

test("uploading a celebration background marks organization templates as saved", async () => {
  store.hrAccess = {};

  const result = await orgService.uploadCelebrationBackground("org-1", "Birthday", {
    buffer: Buffer.from("test"),
    mimetype: "image/png",
    size: 4,
  });

  assert.equal(store.hrAccess.CELEBRATION_TEMPLATES_SAVED, true);
  assert.equal(store.hrAccess.CELEBRATION_TEMPLATES.Birthday.background, "s3://test-bucket/org-1/celebration.png");
  assert.equal(result.Birthday.background, "data:image/png;base64,dGVzdA==");
});

test("landscape and portrait pictures are stored and cleared separately", async () => {
  store.hrAccess = {};
  const file = { buffer: Buffer.from("test"), mimetype: "image/png", size: 4 };
  await orgService.uploadCelebrationBackground("org-1", "Birthday", file, "landscape");
  await orgService.uploadCelebrationBackground("org-1", "Birthday", file, "portrait");

  let birthday = store.hrAccess.CELEBRATION_TEMPLATES.Birthday;
  assert.ok(birthday.background);
  assert.ok(birthday.portraitBackground);

  await orgService.updateCelebrationTemplates("org-1", { Birthday: { portraitBackground: null } });
  birthday = store.hrAccess.CELEBRATION_TEMPLATES.Birthday;
  assert.ok(birthday.background);
  assert.equal(birthday.portraitBackground, null);
});

test("a picture saved before the split moves to the orientation it was used for", async () => {
  store.hrAccess = { CELEBRATION_TEMPLATES: { Birthday: { orientation: "portrait", background: "s3://test-bucket/org-1/old.png" } } };
  const { templates } = await orgService.getCelebrationTemplates("org-1");
  assert.equal(templates.Birthday.background, null);
  assert.ok(templates.Birthday.portraitBackground);
});
