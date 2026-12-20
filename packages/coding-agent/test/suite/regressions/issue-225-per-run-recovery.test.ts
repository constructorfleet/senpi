import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/compat";
import { afterEach, expect, it, vi } from "vitest";
import type { LifecycleSessionBinding } from "../../../src/core/lifecycle-session-binding.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { isRecord } from "../../../src/core/work-custody-record.ts";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0).reverse()) harness.cleanup();
});

function bindingOf(harness: Harness): LifecycleSessionBinding {
	return (harness.session as unknown as { _lifecycleBinding: LifecycleSessionBinding })._lifecycleBinding;
}

it("records one interruption and scans once for every consumed ticket in a run", async () => {
	// senpi#225: many delivery tickets from one interrupted run must share recovery work.
	const original = await createHarness({ persistSession: true });
	harnesses.push(original);
	const manager = original.sessionManager;
	for (let index = 0; index < 6; index++) {
		const ticket = original.session.workObligations.open(`delivery:${index}`, "background").ticket();
		const transcriptEntryId = manager.appendCustomMessageEntry("senpi-test:delivery", `delivery ${index}`, false, {
			ticketId: ticket,
		});
		original.session.workObligations.consumed(ticket, { runId: "interrupted-run", transcriptEntryId });
	}
	manager.appendMessage(
		fauxAssistantMessage(fauxToolCall("read", { path: "fixture.txt" }), { stopReason: "toolUse" }),
	);
	await manager.persistHeaderNow();
	await manager.transcriptCommitted();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("A persisted session file is required");

	original.session.dispose();
	const reopened = await createHarness({
		siblingOf: original,
		sessionManager: SessionManager.open(sessionFile),
	});
	harnesses.push(reopened);
	const entries = vi.spyOn(reopened.sessionManager, "entries");
	const buildContext = vi.spyOn(reopened.sessionManager, "buildSessionContext");

	await bindingOf(reopened).restore();

	const interruptions = (await reopened.sessionManager.getEntries()).filter(
		(entry) => entry.type === "custom" && entry.customType === "interrupted-run",
	);
	expect.soft(interruptions).toHaveLength(1);
	expect.soft(interruptions[0]).toMatchObject({
		data: { runId: "interrupted-run", status: "INTERRUPTED", reason: "host_restart" },
	});
	expect.soft(entries).toHaveBeenCalledTimes(1);
	expect.soft(buildContext).toHaveBeenCalledTimes(1);
});

it("does not scan or record again after a recovered run is settled", async () => {
	const original = await createHarness({ persistSession: true });
	harnesses.push(original);
	const manager = original.sessionManager;
	const ticket = original.session.workObligations.open("delivery:one", "background").ticket();
	const transcriptEntryId = manager.appendCustomMessageEntry("senpi-test:delivery", "delivery", false, {
		ticketId: ticket,
	});
	original.session.workObligations.consumed(ticket, { runId: "interrupted-run", transcriptEntryId });
	await manager.persistHeaderNow();
	await manager.transcriptCommitted();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("A persisted session file is required");

	original.session.dispose();
	const firstRestart = await createHarness({
		siblingOf: original,
		sessionManager: SessionManager.open(sessionFile),
	});
	harnesses.push(firstRestart);
	const firstEntries = vi.spyOn(firstRestart.sessionManager, "entries");
	await bindingOf(firstRestart).restore();
	await firstRestart.sessionManager.transcriptCommitted();
	expect(firstEntries).toHaveBeenCalledTimes(1);

	firstRestart.session.dispose();
	const secondRestart = await createHarness({
		siblingOf: firstRestart,
		sessionManager: SessionManager.open(sessionFile),
	});
	harnesses.push(secondRestart);
	const secondEntries = vi.spyOn(secondRestart.sessionManager, "entries");
	const secondContext = vi.spyOn(secondRestart.sessionManager, "buildSessionContext");
	await bindingOf(secondRestart).restore();

	expect(secondEntries).not.toHaveBeenCalled();
	expect(secondContext).not.toHaveBeenCalled();
	expect(
		(await secondRestart.sessionManager.getEntries()).filter(
			(entry) => entry.type === "custom" && entry.customType === "interrupted-run",
		),
	).toHaveLength(1);
});

it("keeps existing per-ticket interruption entries in a legacy session", async () => {
	const original = await createHarness({ persistSession: true });
	harnesses.push(original);
	const manager = original.sessionManager;
	const tickets: string[] = [];
	for (let index = 0; index < 2; index++) {
		const ticket = original.session.workObligations.open(`delivery:${index}`, "background").ticket();
		tickets.push(ticket);
		const transcriptEntryId = manager.appendCustomMessageEntry("senpi-test:delivery", `delivery ${index}`, false, {
			ticketId: ticket,
		});
		original.session.workObligations.consumed(ticket, { runId: "interrupted-run", transcriptEntryId });
		manager.appendCustomEntry("interrupted-run", {
			ticketId: ticket,
			runId: "interrupted-run",
			status: "INTERRUPTED",
			reason: "host_restart",
			at: "2026-12-20T00:00:00.000Z",
		});
	}
	await manager.persistHeaderNow();
	await manager.transcriptCommitted();
	const sessionFile = manager.getSessionFile();
	if (!sessionFile) throw new Error("A persisted session file is required");

	original.session.dispose();
	const reopened = await createHarness({
		siblingOf: original,
		sessionManager: SessionManager.open(sessionFile),
	});
	harnesses.push(reopened);
	const entries = vi.spyOn(reopened.sessionManager, "entries");
	await bindingOf(reopened).restore();

	const interruptions = (await reopened.sessionManager.getEntries()).filter(
		(entry) => entry.type === "custom" && entry.customType === "interrupted-run",
	);
	expect(interruptions).toHaveLength(2);
	expect(
		interruptions
			.map((entry) =>
				entry.type === "custom" && isRecord(entry.data) && typeof entry.data.ticketId === "string"
					? entry.data.ticketId
					: undefined,
			)
			.sort(),
	).toEqual([...tickets].sort());
	expect(entries).toHaveBeenCalledTimes(1);
});
