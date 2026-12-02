// Per-provider concurrency slots, shared by the grading queue and by compile/chat LLM calls.
import type { JudgeConfig } from '#lib/types';
import * as repo from '#lib/server/repo';

// Interactive callers (`acquire`) waiting on a provider are served before the queue takes a freed slot.

export class ProviderSlots {
	private inUse = new Map<string, number>();
	private waiters = new Map<string, { limit: () => number; resolve: () => void }[]>();
	private listeners = new Set<() => void>();

	used(providerId: string): number {
		return this.inUse.get(providerId) ?? 0;
	}

	/** Interactive callers (compile/chat) currently waiting for a slot on the provider. */
	waiting(providerId: string): number {
		return this.waiters.get(providerId)?.length ?? 0;
	}

	/** Take a slot if fewer than `limit` are in use and nobody is waiting. Returns success. */
	tryAcquire(providerId: string, limit: number): boolean {
		if (this.waiters.get(providerId)?.length) return false;
		if (this.used(providerId) >= Math.max(1, limit)) return false;
		this.inUse.set(providerId, this.used(providerId) + 1);
		return true;
	}

	/** Wait for a slot (FIFO among waiters). `limit` is re-read when a slot frees up. */
	acquire(providerId: string, limit: () => number, signal?: AbortSignal): Promise<void> {
		if (this.tryAcquire(providerId, limit())) return Promise.resolve();
		return new Promise((resolve, reject) => {
			const entry = {
				limit,
				resolve: () => {
					signal?.removeEventListener('abort', onAbort);
					resolve();
				}
			};
			const onAbort = () => {
				const list = this.waiters.get(providerId) ?? [];
				const i = list.indexOf(entry);
				if (i >= 0) list.splice(i, 1);
				this.notify();
				reject(signal?.reason instanceof Error ? signal.reason : new Error('Aborted'));
			};
			if (signal?.aborted) return onAbort();
			signal?.addEventListener('abort', onAbort, { once: true });
			const list = this.waiters.get(providerId) ?? [];
			list.push(entry);
			this.waiters.set(providerId, list);
		});
	}

	release(providerId: string): void {
		const n = this.used(providerId) - 1;
		if (n > 0) this.inUse.set(providerId, n);
		else this.inUse.delete(providerId);
		this.drain(providerId);
		this.notify();
	}

	/** Called after any slot is released (the grading queue re-pumps). Returns an unsubscribe fn. */
	onRelease(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	private drain(providerId: string) {
		const list = this.waiters.get(providerId);
		while (list?.length && this.used(providerId) < Math.max(1, list[0].limit())) {
			const w = list.shift()!;
			this.inUse.set(providerId, this.used(providerId) + 1);
			w.resolve();
		}
		if (list && !list.length) this.waiters.delete(providerId);
	}

	private notify() {
		for (const fn of this.listeners) {
			try {
				fn();
			} catch (err) {
				console.error('[slots] listener failed', err);
			}
		}
	}
}

const KEY = Symbol.for('evalbot.providerSlots');
type G = typeof globalThis & { [KEY]?: ProviderSlots };

/** Process-wide slots (HMR-safe). */
export function providerSlots(): ProviderSlots {
	const g = globalThis as G;
	return (g[KEY] ??= new ProviderSlots());
}

/** Run fn while holding one of the provider's slots. */
export async function withProviderSlot<T>(
	providerId: string,
	limit: () => number,
	fn: () => Promise<T>,
	signal?: AbortSignal,
	slots: ProviderSlots = providerSlots()
): Promise<T> {
	await slots.acquire(providerId, limit, signal);
	try {
		return await fn();
	} finally {
		slots.release(providerId);
	}
}

/** Run fn holding a slot of the judge's provider (limit = ProviderConfig.maxConcurrency). */
export function withJudgeSlot<T>(
	judge: Pick<JudgeConfig, 'providerId'>,
	fn: () => Promise<T>,
	signal?: AbortSignal
): Promise<T> {
	return withProviderSlot(
		judge.providerId,
		() => repo.getProvider(judge.providerId)?.maxConcurrency ?? 1,
		fn,
		signal
	);
}
