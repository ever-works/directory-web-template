import type { Page, Locator } from '@playwright/test';

/**
 * Page object for the public search bar on the listing/home page.
 *
 * A layout can render one search box per breakpoint and hide the others with CSS
 * (`HomeTwoFilters` renders mobile, tablet and desktop boxes, the hidden mobile one first),
 * so the locators take the first *visible* match, not the first in the DOM.
 */
export class SearchBar {
	readonly page: Page;
	readonly input: Locator;
	readonly clearButton: Locator;

	constructor(page: Page) {
		this.page = page;
		this.input = page.locator('input[placeholder*="Search" i]').filter({ visible: true }).first();
		this.clearButton = page.locator('button', { hasText: '×' }).filter({ visible: true }).first();
	}

	/** Type a search term into the search input */
	async search(term: string) {
		await this.input.fill(term);
	}

	/** Clear the search input */
	async clear() {
		await this.input.clear();
	}

	/** Get current value of the search input */
	async getValue(): Promise<string> {
		return (await this.input.inputValue()) ?? '';
	}
}
