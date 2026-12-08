const test = require("node:test");
const assert = require("node:assert/strict");
const { findActor, toActor } = require("../src/utils/notificationActor");

const people = [
  { id: "1", firstName: "Shiva", lastName: "Guru", employeeCode: "KM011" },
  { id: "2", firstName: "sudhagar", lastName: "M", employeeCode: "KM020" },
  { id: "3", firstName: "Ravi", lastName: null, employeeCode: "KM030" },
  { id: "4", firstName: "Ravi", lastName: null, employeeCode: "KM031" },
];

test("finds the person by employee code or leading name", () => {
  assert.equal(findActor("Shiva Guru (KM011) used a device", people).id, "1");
  assert.equal(findActor("sudhagar M requested WFH from 2026-12-10", people).id, "2");
  assert.equal(findActor("Your break time is over.", people), null);
});

test("shows nobody when two people share the name", () => {
  assert.equal(findActor("Ravi requested leave", people), null);
});

test("private photos go through the authenticated route", () => {
  assert.equal(toActor({ ...people[0], avatarStorageKey: "k" }).avatarUrl, "/api/employees/1/avatar-file");
  assert.equal(toActor(people[0]).avatarUrl, null);
});
