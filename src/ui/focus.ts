/** Key of the focused control inside `container`, so a re-render can give focus back to it. */
export function readFocusKey(container: HTMLElement): string | null {
	const active = container.ownerDocument.activeElement;
	// Toggles carry the key on their wrapper, while the checkbox inside has the focus.
	return active && container.contains(active)
		? (active.closest('[data-focus-key]')?.getAttribute('data-focus-key') ?? null)
		: null;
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
	(element.querySelector<HTMLElement>('input[type="checkbox"]') ?? element).focus({ preventScroll: true });
	return true;
}
