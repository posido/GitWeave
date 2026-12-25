/** Key of the focused control inside `container`, so a re-render can give focus back to it. */
export function readFocusKey(container: HTMLElement): string | null {
	const active = container.ownerDocument.activeElement;
	return active && container.contains(active) ? active.getAttribute('data-focus-key') : null;
}

/** Focuses the enabled control with this `data-focus-key`. Returns whether there was one. */
export function restoreFocus(container: HTMLElement, key: string | null): boolean {
	if (!key) {
		return false;
	}
	const element = Array.from(container.querySelectorAll<HTMLElement>('[data-focus-key]')).find(
		(item) => item.getAttribute('data-focus-key') === key,
	);
	if (!element || element.hasAttribute('disabled')) {
		return false;
	}
	element.focus({ preventScroll: true });
	return true;
}
