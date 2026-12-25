import { HeadingInfo } from '../types';

/** Rounded to minutes, so the text does not tick while reading. */
export function formatRemainingTime(milliseconds: number): string {
	if (milliseconds <= 0) return '';
	const totalMinutes = Math.round(milliseconds / 60000);
	if (totalMinutes < 1) return 'Less than a minute left';

	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours === 0) return `${minutes} min left`;
	return minutes === 0 ? `${hours} h left` : `${hours} h ${minutes} min left`;
}

/** Section name for the menu, indented by heading level instead of showing # marks. */
export function headingMenuLabel(heading: HeadingInfo): string {
	return `${'\u2003'.repeat(Math.max(0, heading.level - 1))}${heading.text}`;
}
