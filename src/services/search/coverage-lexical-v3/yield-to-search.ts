/** End the current microtask chain between large persistence operations. */
export async function yieldToSearch(): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, 0));
}
