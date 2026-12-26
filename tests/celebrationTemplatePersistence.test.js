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
