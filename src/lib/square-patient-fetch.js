// Square turns away a burst of calls with a 429 and does nothing with them, so asking again is always safe, writes included.
// The year-end tax save failed every night in December 2026 because nobody asked twice.
const WAITS = [500, 1000, 2000, 4000, 8000];

/** fetch(), but a "too many requests" is waited out. The last answer is returned whatever it is. */
export async function patientFetch(url, init) {
    for (const wait of WAITS) {
        const response = await fetch(url, init);
        if (response.status !== 429) return response;
        // The random part keeps calls that were refused together from coming back together.
        await new Promise((resolve) => setTimeout(resolve, wait + Math.random() * wait));
    }
    return fetch(url, init);
}
