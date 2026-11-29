// #188: what counts as a send in Gmail (D18 b). Names are the accessible names Gmail gives its controls.
import { describe, expect, it } from "vitest";
import { gmailClickSend, gmailKeySend, isGmail } from "../src/pure/gmailSend";

const GMAIL = "https://mail.google.com/mail/u/0/#inbox?compose=new";
const OTHER = "https://mail.example.com/compose";
/** Gmail's Send button names wrap the shortcut in bidi marks. */
const SEND_MAC = "Send \u202a(⌘Enter)\u202c";
const SEND_PC = "Send \u202a(Ctrl-Enter)\u202c";

describe("gmailClickSend", () => {
  it("only applies on mail.google.com", () => {
    expect(isGmail(GMAIL)).toBe(true);
    expect(isGmail("https://mail.google.com.evil.example/")).toBe(false);
    expect(gmailClickSend(OTHER, { role: "button", name: "Tomorrow morning", dialogName: "Schedule send" })).toEqual([]);
  });
  it.each([
    ["compose window Send (macOS)", "button", SEND_MAC],
    ["compose window Send (Windows)", "button", SEND_PC],
    ["reply Send", "button", "Send"],
    ["More send options", "button", "More send options"],
    ["Schedule send menu item", "menuitem", "Schedule send"],
    ["Send anyway (missing attachment)", "button", "Send anyway"],
  ])("%s is a send", (_label, role, name) => {
    const d = gmailClickSend(GMAIL, { role, name });
    expect(d).toHaveLength(1);
    expect(d[0].category).toBe("b");
    expect(d[0].reason).toMatch(/sends email in Gmail/);
    expect(d[0].reason).not.toMatch(/[\u202a-\u202e]/);
  });
  it.each(["Tomorrow morning", "Tomorrow afternoon", "Monday morning", "Pick date & time"])("%s in the Schedule send dialog schedules a send", (name) => {
    const d = gmailClickSend(GMAIL, { role: "menuitem", name, dialogName: "Schedule send" });
    expect(d).toEqual([{ category: "b", reason: expect.stringMatching(/Schedule send dialog schedules the email/) }]);
  });
  it("the Schedule send dialog's own Schedule send button is a send", () => {
    expect(gmailClickSend(GMAIL, { role: "button", name: "Schedule send", dialogName: "Pick date & time" })[0].category).toBe("b");
  });
  it.each([
    ["Undo (the undo-send window)", "button", "Undo", undefined],
    ["View message", "link", "View message", undefined],
    ["Compose", "button", "Compose", undefined],
    ["Reply", "button", "Reply", undefined],
    ["Forward", "button", "Forward", undefined],
    ["Discard draft", "button", "Discard draft", undefined],
    ["Cancel in the Schedule send dialog", "button", "Cancel", "Schedule send"],
    ["Close in the Schedule send dialog", "button", "Close", "Schedule send"],
    ["a time choice in some other dialog", "menuitem", "Tomorrow morning", "Snooze until…"],
    ["a label in the Schedule send dialog", "heading", "Schedule send", "Schedule send"],
  ])("%s is not a send", (_label, role, name, dialogName) => {
    expect(gmailClickSend(GMAIL, { role, name, dialogName })).toEqual([]);
  });
});

describe("gmailKeySend", () => {
  it.each(["Control+Enter", "Meta+Enter", "ControlOrMeta+Enter", "ctrl+Return", "Meta+NumpadEnter", "Shift+Meta+Enter"])("%s in compose or reply is a send", (chord) => {
    const d = gmailKeySend(GMAIL, chord, { role: "textbox", name: "Message Body" });
    expect(d).toEqual([{ category: "b", reason: `${chord} sends the email being written in Gmail` }]);
  });
  it.each(["Enter", " ", "Space"])("%s on a focused Send button is a send", (chord) => {
    expect(gmailKeySend(GMAIL, chord, { role: "button", name: SEND_MAC })[0].category).toBe("b");
  });
  it("Enter on a time choice in the Schedule send dialog is a send", () => {
    expect(gmailKeySend(GMAIL, "Enter", { role: "menuitem", name: "Tomorrow morning", dialogName: "Schedule send" })[0].category).toBe("b");
  });
  it.each([
    ["plain Enter in the message body (a new line)", "Enter", { role: "textbox", name: "Message Body" }],
    ["Shift+Enter in the body", "Shift+Enter", { role: "textbox", name: "Message Body" }],
    ["Tab", "Tab", { role: "button", name: "Send" }],
    ["Ctrl+B (bold)", "Control+b", { role: "textbox", name: "Message Body" }],
    ["Enter on Undo", "Enter", { role: "button", name: "Undo" }],
  ] as const)("%s is not a send", (_l, chord, focus) => {
    expect(gmailKeySend(GMAIL, chord, focus)).toEqual([]);
  });
  it("does nothing off Gmail", () => {
    expect(gmailKeySend(OTHER, "Meta+Enter", { role: "textbox" })).toEqual([]);
  });
});
