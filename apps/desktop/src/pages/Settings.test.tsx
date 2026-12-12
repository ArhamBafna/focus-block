/**
 * @vitest-environment happy-dom
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Settings from "./Settings";

vi.mock("../lib/ipc", () => ({
  ipc: {
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
    checkExtensionBridge: vi.fn(),
    repairExtensionBridge: vi.fn(),
  },
}));

import { ipc } from "../lib/ipc";

const getSettingsMock = vi.mocked(ipc.getSettings);
const updateSettingsMock = vi.mocked(ipc.updateSettings);
const checkExtensionBridgeMock = vi.mocked(ipc.checkExtensionBridge);
const repairExtensionBridgeMock = vi.mocked(ipc.repairExtensionBridge);

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Desktop Settings page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSettingsMock.mockResolvedValue({
      os_allowlist_enabled: true,
      stop_challenge_lockdown: true,
      stop_challenge_focus: false,
    });
    updateSettingsMock.mockResolvedValue(null);
    checkExtensionBridgeMock.mockResolvedValue({
      linked: true,
      manifest_path: "C:\\path\\com.focusblock.bridge.json",
      host_path: "C:\\path\\focus-native-host.exe",
      message: "Bridge healthy",
    });
  });

  afterEach(() => {
    cleanup();
  });

  it("renders linked extension status when healthy", async () => {
    render(<Settings />);

    await waitFor(() => {
      expect(screen.getByText("Extension linked")).toBeTruthy();
    });

    expect(screen.queryByText("Repair")).toBeNull();
  });

  it("renders unlinked extension status and repair button when not linked", async () => {
    checkExtensionBridgeMock.mockResolvedValue({
      linked: false,
      manifest_path: null,
      host_path: null,
      message: "Registry key not found",
    });

    render(<Settings />);

    await waitFor(() => {
      expect(screen.getByText("Extension not linked")).toBeTruthy();
      expect(screen.getByText("Repair")).toBeTruthy();
    });
  });

  it("repairs extension bridge when Repair button is clicked", async () => {
    checkExtensionBridgeMock.mockResolvedValueOnce({
      linked: false,
      manifest_path: null,
      host_path: null,
      message: "Registry key not found",
    });
    repairExtensionBridgeMock.mockResolvedValueOnce({
      linked: true,
      manifest_path: "C:\\path\\com.focusblock.bridge.json",
      host_path: "C:\\path\\focus-native-host.exe",
      message: "Repaired",
    });

    render(<Settings />);

    await waitFor(() => {
      expect(screen.getByText("Repair")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("Repair"));

    await waitFor(() => {
      expect(repairExtensionBridgeMock).toHaveBeenCalled();
      expect(screen.getByText("Extension linked")).toBeTruthy();
    });
  });

  it("still renders extension bridge status and repair button when getSettings fails, and recovers on Retry", async () => {
    getSettingsMock.mockRejectedValueOnce(new Error("Connection refused"));
    checkExtensionBridgeMock.mockResolvedValueOnce({
      linked: false,
      manifest_path: null,
      host_path: null,
      message: "Registry key not found",
    });

    render(<Settings />);

    await waitFor(() => {
      expect(screen.getByText("Connection refused")).toBeTruthy();
      expect(screen.getByText("Extension not linked")).toBeTruthy();
      expect(screen.getByText("Repair")).toBeTruthy();
    });

    getSettingsMock.mockResolvedValueOnce({
      os_allowlist_enabled: true,
      stop_challenge_lockdown: true,
      stop_challenge_focus: false,
    });
    checkExtensionBridgeMock.mockResolvedValueOnce({
      linked: true,
      manifest_path: "C:\\path\\com.focusblock.bridge.json",
      host_path: "C:\\path\\focus-native-host.exe",
      message: "Bridge healthy",
    });

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => {
      expect(screen.getByRole("switch", { name: "OS Essentials Allowlist" })).toBeTruthy();
      expect(screen.getByText("Extension linked")).toBeTruthy();
    });
  });

  it("renders both stop challenge toggles from getSettings and persists full settings on toggle", async () => {
    render(<Settings />);

    const lockdownSwitch = await screen.findByRole("switch", {
      name: "Require stop challenge in Lockdown",
    });
    const focusSwitch = screen.getByRole("switch", {
      name: "Require stop challenge in Focus",
    });

    expect(lockdownSwitch.getAttribute("aria-checked")).toBe("true");
    expect(focusSwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(lockdownSwitch);
    await waitFor(() => {
      expect(updateSettingsMock).toHaveBeenCalledWith({
        os_allowlist_enabled: true,
        stop_challenge_lockdown: false,
        stop_challenge_focus: false,
      });
      expect(lockdownSwitch.getAttribute("aria-checked")).toBe("false");
    });

    fireEvent.click(focusSwitch);
    await waitFor(() => {
      expect(updateSettingsMock).toHaveBeenCalledWith({
        os_allowlist_enabled: true,
        stop_challenge_lockdown: false,
        stop_challenge_focus: true,
      });
      expect(focusSwitch.getAttribute("aria-checked")).toBe("true");
    });
  });

  it("shows service refusal message and keeps toggle state when mid-session save fails", async () => {
    updateSettingsMock.mockRejectedValueOnce(
      new Error("Cannot change stop challenge settings while a focus session is active. Stop the session first.")
    );

    render(<Settings />);

    const lockdownSwitch = await screen.findByRole("switch", {
      name: "Require stop challenge in Lockdown",
    });
    expect(lockdownSwitch.getAttribute("aria-checked")).toBe("true");

    fireEvent.click(lockdownSwitch);

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain(
        "Cannot change stop challenge settings while a focus session is active"
      );
    });
    expect(lockdownSwitch.getAttribute("aria-checked")).toBe("true");
  });
});
