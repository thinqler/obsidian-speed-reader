import { describe, expect, it } from 'vitest';
import { formatRemainingTime, headingMenuLabel } from '../src/utils/labels';

describe('formatRemainingTime', () => {
	it('rounds to whole minutes', () => {
		expect(formatRemainingTime(21 * 60000 + 29000)).toBe('21 min left');
		expect(formatRemainingTime(21 * 60000 + 31000)).toBe('22 min left');
	});

	it('handles the last minute and the end', () => {
		expect(formatRemainingTime(20000)).toBe('Less than a minute left');
		expect(formatRemainingTime(0)).toBe('');
	});

	it('uses hours for long texts', () => {
		expect(formatRemainingTime(60 * 60000)).toBe('1 h left');
		expect(formatRemainingTime(125 * 60000)).toBe('2 h 5 min left');
	});
});

describe('headingMenuLabel', () => {
	it('indents by level without # marks', () => {
		expect(headingMenuLabel({ level: 1, text: 'Title', wordIndex: 0 })).toBe('Title');
		expect(headingMenuLabel({ level: 3, text: 'Part', wordIndex: 0 })).toBe('\u2003\u2003Part');
	});
});
