import fontData from '../../assets/OpenDyslexic3-Regular.woff';

/** Mirrored in styles.css (.font-opendyslexic). */
const FONT_FAMILY = 'Speed Reader OpenDyslexic';

const loadedDocuments = new WeakSet<Document>();

/** Makes the bundled font available in a window. Loaded only when the user picks it. */
export async function loadOpenDyslexic(doc: Document): Promise<void> {
	if (loadedDocuments.has(doc)) return;
	const view = doc.defaultView;
	if (!view) return;

	const face = new view.FontFace(FONT_FAMILY, `url(${fontData})`);
	await face.load();
	doc.fonts.add(face);
	loadedDocuments.add(doc);
}
