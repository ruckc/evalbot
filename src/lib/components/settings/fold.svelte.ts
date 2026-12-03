// Open/closed state of a foldable block on the Settings page, remembered per block in localStorage.
// Storage can be missing (SSR) or throw (private mode, blocked site data): it then falls back to
// `initial` and simply isn't remembered.

const PREFIX = 'evalbot.settings.open.';

export class Fold {
	#key: string;
	#open = $state(false);

	constructor(name: string, initial = false) {
		this.#key = PREFIX + name;
		this.#open = initial;
		try {
			const v = localStorage.getItem(this.#key);
			if (v === '1' || v === '0') this.#open = v === '1';
		} catch {
			// not available: keep the default
		}
	}

	get open(): boolean {
		return this.#open;
	}

	set open(v: boolean) {
		this.#open = v;
		try {
			localStorage.setItem(this.#key, v ? '1' : '0');
		} catch {
			// not available: not remembered
		}
	}
}
