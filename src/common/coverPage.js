/**
 * Make the page around `start` inert, so that nothing there can take focus or
 * be read, along with what React adds later. Toasts are left out, so that they
 * are still announced, and can be closed while one of the site's own dialogs is
 * open. Returns the function that undoes it.
 */
export default function coverPage(start) {
    const covered = [];
    const cover = () => {
        for (
            let node = start;
            // Null once React has removed the dialog, just before cleanup.
            node.parentElement && node.parentElement !== document.body;
            node = node.parentElement
        ) {
            for (const sibling of node.parentElement.children) {
                if (
                    sibling !== node &&
                    !sibling.inert &&
                    !sibling.matches(".Toastify")
                ) {
                    sibling.inert = true;
                    covered.push(sibling);
                }
            }
        }
    };
    cover();
    // A new listing's buttons must not work behind the dialog either.
    const pageChanges = new MutationObserver(cover);
    pageChanges.observe(document.body, { childList: true, subtree: true });
    return () => {
        pageChanges.disconnect();
        for (const node of covered) node.inert = false;
    };
}
