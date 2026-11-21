// Layout of the LED segments of one spectrum bar inside its box (pure, tested in test/spectrum-layout.test.ts).
// All sizes are in device pixels.

export interface SegmentLayout {
	rows: number; // segments that are drawn (can be fewer than the server's segments when the box is low)
	gap: number; // space between rows
	segHeight: number;
}

const MIN_SEGMENT = 2;

// Fits `segments` rows with `gap` between them into `area` pixels. When even that is too much (a low strip with 24 or
// 32 segments), the gap goes first, and then rows are merged (fewer, higher rows). The stack never exceeds the area.
export function layoutSegments(area: number, segments: number, gap: number): SegmentLayout {
	const count = Math.max(1, Math.floor(segments));
	const room = Math.max(0, area);
	if (count * MIN_SEGMENT + (count - 1) * gap <= room) {
		return { rows: count, gap, segHeight: (room - (count - 1) * gap) / count };
	}
	if (count * MIN_SEGMENT <= room) {
		return { rows: count, gap: 0, segHeight: room / count };
	}
	const rows = Math.max(1, Math.floor(room / MIN_SEGMENT));
	return { rows, gap: 0, segHeight: room / rows };
}

// A level of the server's `segments` (0 = off) as a row count of the drawn rows. Anything above zero shows at least one row.
export function mapLevel(level: number, segments: number, rows: number): number {
	if (level <= 0) { return 0; }
	if (rows >= segments) { return Math.min(level, rows); }
	return Math.min(rows, Math.max(1, Math.round(level * rows / segments)));
}
