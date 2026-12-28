import type { SessionEvent } from './events';
import type { ModelCapabilities } from '$lib/attachments';

export type TimelineItem =
	| { kind: 'user'; id: string; text: string }
	| { kind: 'agent-text'; id: string; text: string; done: boolean }
	| {
			kind: 'tool';
			id: string;
			tool: string;
			input: Record<string, unknown>;
			status: 'pending' | 'done' | 'error';
			error?: string;
	  }
	| { kind: 'error'; id: string; message: string };

export interface ModelRef {
	id: string;
	providerID: string;
}

export interface ModelSummary extends ModelRef {
	name: string;
	free?: boolean;
	capabilities: ModelCapabilities;
}

export interface PermissionRequest {
	id: string;
	action: string;
	resources: string[];
}

export interface PromptFile {
	uri: string;
	mime: string;
	name: string;
}

/**
 * Drives the chat timeline off opencode's durable per-session SSE stream.
 * One class instance == one opencode session's live view. Reconnects with
 * `?after=<lastSeq>` on any dropped connection so opencode replays only what
 * was missed (see docs/03_opencode_backend_spec.md, session lifecycle §5).
 */
export class OpencodeSession {
	items = $state<TimelineItem[]>([]);
	busy = $state(false);
	connected = $state(false);
	models = $state<ModelSummary[]>([]);
	model = $state<ModelSummary | null>(null);
	canSetKitchenDefault = $state(false);
	kitchenDefaultOverride = $state<ModelRef | null>(null);
	pendingPermissions = $state<PermissionRequest[]>([]);
	destroyed = $state(false);
	deploying = $state(false);
	deployed = $state(false);
	deployResult = $state<{ action: 'deploy' | 'undeploy'; success: boolean; log: string; url?: string; revision?: string | null } | null>(
		null
	);
	savingSource = $state(false);
	sourceSaveError = $state<string | null>(null);
	sourceSavedAt = $state<string | null>(null);

	sessionId: string | null = null;
	private itemIndex = new Map<string, number>();
	private lastSeq = 0;
	private eventSource: EventSource | null = null;
	private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	private reconnectFailures = 0;
	private permissionPollTimer: ReturnType<typeof setTimeout> | null = null;
	private permissionPollInFlight: number | null = null;
	private permissionPollFailures = 0;
	private generation = 0;

	constructor(
		private projectId: string,
		initialSourceSavedAt: string | null = null
	) {
		this.sourceSavedAt = initialSourceSavedAt;
	}

	async init() {
		const generation = ++this.generation;
		this.destroyed = false;
		this.connected = false;
		this.reconnectFailures = 0;
		this.permissionPollFailures = 0;
		// A cold sandbox can take up to ~5min to provision (see
		// docs/03_opencode_backend_spec.md), and the request that lands on a
		// still-provisioning sandbox can fail transiently (proxy timeout,
		// connection reset) well before that. Retry with backoff instead of
		// surfacing a one-shot failure that only a manual page refresh recovers.
		const modelsRes = await this.fetchWithRetry(
			`/api/kitchen/${this.projectId}/models`,
			undefined,
			8,
			generation
		);
		if (!this.isActive(generation)) return;
		const { models, defaultModel, canSetKitchenDefault, kitchenDefaultOverride } =
			(await modelsRes.json()) as {
				models: ModelSummary[];
				defaultModel: ModelSummary | null;
				canSetKitchenDefault: boolean;
				kitchenDefaultOverride: ModelRef | null;
			};
		if (!this.isActive(generation)) return;
		this.models = models;
		this.canSetKitchenDefault = canSetKitchenDefault;
		this.kitchenDefaultOverride = kitchenDefaultOverride;
		// The server already resolved this (Kitchen override, else the
		// platform default "Luna", else a best-effort fallback) — see
		// src/routes/api/kitchen/[projectId]/models/+server.ts.
		this.model = defaultModel ?? models[0] ?? null;

		const sessionRes = await this.fetchWithRetry(
			`/api/kitchen/${this.projectId}/session`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ model: this.model })
			},
			8,
			generation
		);
		if (!this.isActive(generation)) return;
		const { sessionId } = (await sessionRes.json()) as { sessionId: string };
		if (!this.isActive(generation)) return;
		this.sessionId = sessionId;
		this.connect(generation);

		// opencode doesn't durably-event permission requests, so we poll for
		// them — see the note in the server-side permission route.
		this.schedulePermissionPoll(1500, generation);
	}

	private isActive(generation: number) {
		return this.generation === generation;
	}

	private schedulePermissionPoll(delayMs: number, generation: number) {
		if (this.destroyed || !this.isActive(generation)) return;
		if (this.permissionPollTimer) clearTimeout(this.permissionPollTimer);
		this.permissionPollTimer = setTimeout(() => this.pollPermissions(generation), delayMs);
	}

	private async fetchWithRetry(
		url: string,
		init?: RequestInit,
		maxAttempts = 8,
		generation = this.generation
	) {
		let lastErr: unknown;
		for (let attempt = 0; attempt < maxAttempts; attempt++) {
			if (!this.isActive(generation)) throw new Error('OpenCode initialization was cancelled.');
			if (attempt > 0) {
				await new Promise((r) => setTimeout(r, Math.min(2000 * attempt, 15000)));
				if (!this.isActive(generation)) throw new Error('OpenCode initialization was cancelled.');
			}
			try {
				const res = await fetch(url, init);
				if (!this.isActive(generation)) throw new Error('OpenCode initialization was cancelled.');
				if (res.ok) return res;
				lastErr = new Error(`${res.status} ${res.statusText}`);
			} catch (err) {
				lastErr = err;
				if (!this.isActive(generation)) break;
			}
		}
		throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
	}

	private async pollPermissions(generation: number) {
		if (
			!this.sessionId ||
			this.destroyed ||
			!this.isActive(generation) ||
			this.permissionPollInFlight === generation
		) {
			return;
		}
		const sessionId = this.sessionId;
		this.permissionPollInFlight = generation;
		let ok = false;
		try {
			const res = await fetch(`/api/kitchen/${this.projectId}/session/${sessionId}/permission`);
			if (!this.isActive(generation)) return;
			if (res.ok) {
				const { permissions } = (await res.json()) as { permissions: PermissionRequest[] };
				if (!this.isActive(generation)) return;
				this.pendingPermissions = permissions;
				ok = true;
			}
		} catch {
			// Transient — next poll will retry, with backoff below.
		} finally {
			if (this.permissionPollInFlight === generation) this.permissionPollInFlight = null;
		}
		if (!this.isActive(generation)) return;
		// A busy/recovering sandbox is exactly when hammering it with a fixed
		// 1.5s-interval poll is most harmful — it competes with whatever's
		// actually taking the sandbox's attention and can prevent it from ever
		// catching up. Back off on failure, capped at 15s; reset on success.
		this.permissionPollFailures = ok ? 0 : this.permissionPollFailures + 1;
		const delay = ok ? 1500 : Math.min(1500 * 2 ** this.permissionPollFailures, 15000);
		this.schedulePermissionPoll(delay, generation);
	}

	async replyPermission(requestId: string, reply: 'once' | 'always' | 'reject') {
		if (!this.sessionId) return;
		await fetch(
			`/api/kitchen/${this.projectId}/session/${this.sessionId}/permission/${requestId}/reply`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ reply })
			}
		);
		this.pendingPermissions = this.pendingPermissions.filter((p) => p.id !== requestId);
	}

	async deploy() {
		await this.runDeployAction('deploy');
	}

	/** Tears down the worker this project deployed (not the sandbox itself — see `destroySandbox`). */
	async undeploy() {
		await this.runDeployAction('undeploy');
	}

	private async runDeployAction(action: 'deploy' | 'undeploy') {
		this.deploying = true;
		this.deployResult = null;
		try {
			const res = await fetch(`/api/kitchen/${this.projectId}/deploy`, {
				method: action === 'deploy' ? 'POST' : 'DELETE'
			});
			const body = (await res.json()) as { success: boolean; log: string; url?: string; revision?: string | null };
			this.deployResult = { action, ...body };
			if (body.success) this.deployed = action === 'deploy';
		} catch (err) {
			this.deployResult = {
				action,
				success: false,
				log: err instanceof Error ? err.message : String(err)
			};
		} finally {
			this.deploying = false;
		}
	}

	async destroySandbox() {
		this.dispose();
		const generation = this.generation;
		const response = await fetch(`/api/kitchen/${this.projectId}`, { method: 'DELETE' });
		// A newer init owns the session now; an older teardown must not mark it
		// destroyed or surface a stale failure into the new generation.
		if (!this.isActive(generation)) return;
		if (!response.ok) throw new Error(await response.text());
		this.destroyed = true;
	}

	/** Manual checkpoint — the server also saves automatically on deploy and before tearing down the sandbox. */
	async saveSource() {
		this.savingSource = true;
		this.sourceSaveError = null;
		try {
			const res = await fetch(`/api/kitchen/${this.projectId}/source`, { method: 'POST' });
			if (!res.ok) throw new Error(await res.text());
			const { savedAt } = (await res.json()) as { savedAt: string };
			this.sourceSavedAt = savedAt;
		} catch (err) {
			this.sourceSaveError = err instanceof Error ? err.message : String(err);
		} finally {
			this.savingSource = false;
		}
	}

	private connect(generation: number) {
		if (!this.sessionId || this.destroyed || !this.isActive(generation)) return;
		this.eventSource?.close();
		const url = `/api/kitchen/${this.projectId}/session/${this.sessionId}/events${
			this.lastSeq ? `?after=${this.lastSeq}` : ''
		}`;
		const es = new EventSource(url);
		this.eventSource = es;
		es.onopen = () => {
			if (!this.isActive(generation)) {
				es.close();
				return;
			}
			this.connected = true;
			this.reconnectFailures = 0;
		};
		es.onmessage = (evt) => {
			if (!this.isActive(generation)) return;
			try {
				this.apply(JSON.parse(evt.data) as SessionEvent);
			} catch {
				// Malformed frame — skip it rather than tearing down the stream.
			}
		};
		es.onerror = () => {
			if (!this.isActive(generation)) {
				es.close();
				return;
			}
			this.connected = false;
			es.close();
			if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
			// Same reasoning as pollPermissions' backoff: a busy/recovering
			// sandbox is exactly when reconnecting every 1.5s flat is most
			// harmful, so back off (capped at 15s) on each consecutive failure.
			this.reconnectFailures += 1;
			const delay = Math.min(1500 * 2 ** (this.reconnectFailures - 1), 15000);
			this.reconnectTimer = setTimeout(() => this.connect(generation), delay);
		};
	}

	async sendPrompt(text: string, files?: PromptFile[]) {
		if (!this.sessionId || (!text.trim() && !files?.length)) return;
		const res = await fetch(`/api/kitchen/${this.projectId}/session/${this.sessionId}/prompt`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ text, files, model: this.model })
		});
		if (!res.ok) {
			const body = (await res.json().catch(() => null)) as { error?: string } | null;
			throw new Error(body?.error ?? `prompt rejected: ${res.status}`);
		}
	}

	async interrupt() {
		if (!this.sessionId) return;
		await fetch(`/api/kitchen/${this.projectId}/session/${this.sessionId}/interrupt`, {
			method: 'POST'
		});
		// opencode's own step-ended event follows the interrupt, but flip this
		// immediately so the Stop button doesn't sit there looking clickable
		// during the round-trip.
		this.busy = false;
	}

	async setModel(model: ModelSummary) {
		this.model = model;
		if (!this.sessionId) return;
		await fetch(`/api/kitchen/${this.projectId}/session/${this.sessionId}/model`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ model })
		});
	}

	/** Head-Chef-only: makes `model` (or, if null, the platform default "Luna") every app in this Kitchen starts with. */
	async setKitchenDefault(model: ModelRef | null) {
		await fetch(`/api/kitchen/${this.projectId}/kitchen-default-model`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ model })
		});
		this.kitchenDefaultOverride = model;
	}

	dispose() {
		// Invalidate every async continuation and timer callback belonging to
		// the previous init, including requests already in flight.
		this.generation += 1;
		this.connected = false;
		this.eventSource?.close();
		this.eventSource = null;
		if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
		if (this.permissionPollTimer) clearTimeout(this.permissionPollTimer);
		this.permissionPollTimer = null;
		this.permissionPollInFlight = null;
	}

	private upsert(item: TimelineItem) {
		const existingIndex = this.itemIndex.get(item.id);
		if (existingIndex === undefined) {
			this.itemIndex.set(item.id, this.items.length);
			this.items.push(item);
		} else {
			this.items[existingIndex] = item;
		}
	}

	private apply(event: SessionEvent) {
		this.lastSeq = Math.max(this.lastSeq, event.durable.seq);

		switch (event.type) {
			case 'session.next.prompt.admitted':
				this.upsert({ kind: 'user', id: event.data.messageID, text: event.data.prompt.text });
				break;

			case 'session.next.step.started':
				this.busy = true;
				break;

			case 'session.next.step.ended':
				this.busy = false;
				break;

			case 'session.next.step.failed':
				this.busy = false;
				this.upsert({
					kind: 'error',
					id: `${event.data.assistantMessageID}:error`,
					message: event.data.error.message
				});
				break;

			case 'session.next.text.started':
				this.upsert({ kind: 'agent-text', id: event.data.textID, text: '', done: false });
				break;

			case 'session.next.text.ended':
				this.upsert({
					kind: 'agent-text',
					id: event.data.textID,
					text: event.data.text,
					done: true
				});
				break;

			case 'session.next.tool.called':
				this.upsert({
					kind: 'tool',
					id: event.data.callID,
					tool: event.data.tool,
					input: event.data.input,
					status: 'pending'
				});
				break;

			case 'session.next.tool.success': {
				const existing = this.items[this.itemIndex.get(event.data.callID) ?? -1];
				this.upsert({
					kind: 'tool',
					id: event.data.callID,
					tool: existing?.kind === 'tool' ? existing.tool : 'tool',
					input: existing?.kind === 'tool' ? existing.input : {},
					status: 'done'
				});
				break;
			}

			case 'session.next.tool.failed': {
				const existing = this.items[this.itemIndex.get(event.data.callID) ?? -1];
				this.upsert({
					kind: 'tool',
					id: event.data.callID,
					tool: existing?.kind === 'tool' ? existing.tool : 'tool',
					input: existing?.kind === 'tool' ? existing.input : {},
					status: 'error',
					error: event.data.error.message
				});
				break;
			}
		}
	}
}
