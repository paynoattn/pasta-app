import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as commands from "../../ipc/commands";
import type { SettingsView } from "../../ipc/bindings/SettingsView";
import { ClipboardPage } from "./ClipboardPage";

vi.mock("../../ipc/commands", () => ({
  EVENTS: {
    chain: "chain-changed",
    history: "history-changed",
    peers: "peers-changed",
    settings: "settings-changed",
    status: "status-changed",
  },
  on: vi.fn().mockResolvedValue(() => {}),
  clearFromHistory: vi.fn(),
  expireAllNow: vi.fn(),
  getSettings: vi.fn(),
  historyClear: vi.fn(),
  pauseForHour: vi.fn(),
  resumeSync: vi.fn(),
  runningApps: vi.fn(),
  setAddToHistory: vi.fn(),
  setDeviceSettings: vi.fn(),
  setHistoryPrefs: vi.fn(),
  setPrivacy: vi.fn(),
  setSyncImages: vi.fn(),
}));
vi.mock("../../platform/platform", () => ({
  platform: "windows",
  detectPlatform: vi.fn(() => "windows"),
  applyPlatform: vi.fn(),
  modKey: vi.fn(() => "Ctrl"),
  keyStoreName: vi.fn(() => "Windows Credential Manager"),
}));

const getSettings = vi.mocked(commands.getSettings);
const setSyncImages = vi.mocked(commands.setSyncImages);

const settingsView: SettingsView = {
  deviceId: "00000000-0000-4000-8000-000000000001",
  deviceName: "win-workstation",
  thisDevice: { mode: "both", effectiveMode: "both", ttlSecs: null, pausedUntil: null },
  ttlChoices: [3600, null],
  addToHistory: true,
  syncImages: true,
  maxImageBytes: 10 * 1024 * 1024,
  skipSensitive: true,
  excludedApps: [],
  builtinExcluded: [],
  historyMaxItems: 500,
  historyKeepDays: 30,
  icloudBridge: false,
  setupDone: true,
};

beforeEach(() => {
  getSettings.mockReset();
  setSyncImages.mockReset();
  getSettings.mockResolvedValue(settingsView);
  setSyncImages.mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("ClipboardPage on Windows", () => {
  it("shows the Sync images toggle and turns it off with setSyncImages", async () => {
    const user = userEvent.setup();
    render(<ClipboardPage />);
    await screen.findByText("This device");

    const toggle = screen.getByRole("switch", { name: "Sync images" });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    // The hint mentions the size limit from the settings (#61).
    expect(screen.getByText(/Copied images up to 10\.0 MB/)).toBeInstanceOf(HTMLElement);

    await user.click(toggle);
    await waitFor(() => expect(setSyncImages).toHaveBeenCalledExactlyOnceWith(false));
  });

  it("keeps the toggle off when the setting is off", async () => {
    getSettings.mockResolvedValue({ ...settingsView, syncImages: false });
    render(<ClipboardPage />);

    const toggle = await screen.findByRole("switch", { name: "Sync images" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
  });
});
