// P127: every choice of a simulated run comes from one seed (mulberry32, as the P42b projection test).

export class Random {
	private state: number;

	constructor(seed: number) {
		this.state = seed >>> 0;
	}

	next(): number {
		this.state = (this.state + 0x6d2b79f5) >>> 0;
		let t = this.state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	}

	/** An integer from `low` to `high`, both included. */
	int(low: number, high: number): number {
		return low + Math.floor(this.next() * (high - low + 1));
	}

	chance(probability: number): boolean {
		return this.next() < probability;
	}

	pick<T>(items: readonly T[]): T {
		return items[Math.floor(this.next() * items.length)] as T;
	}

	/** A generator of its own, so that drawing more in one part does not shift the others. */
	fork(): Random {
		return new Random(Math.floor(this.next() * 4294967296));
	}

	bytes(length: number): Uint8Array {
		return new Uint8Array(length).map(() => this.int(0, 255));
	}
}
