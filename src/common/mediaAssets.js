const mediaAssets = [
    {
        id: "vinunft-logo-png",
        title: "VinuNFT Logo - PNG",
        description:
            "Large transparent VinuNFT logo used by the marketplace app. Best for app pages, ecosystem announcements, and partner directories.",
        format: "PNG",
        dimensions: "1430x1613",
        href: "/vinunft.png",
        preview: "transparent",
    },
    {
        id: "vinunft-logo-svg",
        title: "VinuNFT Logo - Compact SVG",
        description:
            "Compact SVG wrapper of the official transparent VinuNFT logo PNG for lighter partner embeds and thumbnails.",
        format: "SVG",
        dimensions: "384x492",
        href: "/vinunft.svg",
        preview: "transparent",
    },
    {
        id: "vinunft-favicon",
        title: "VinuNFT Favicon",
        description:
            "Square browser and app icon used for VinuNFT tabs, bookmarks, and compact placements.",
        format: "ICO",
        dimensions: "256x256",
        href: "/favicon.ico",
        previewSrc: "/vinunft.png",
        preview: "light",
    },
];

function fileNameFromHref(href) {
    return href.replace(/^.*\//, "");
}

export { fileNameFromHref, mediaAssets };
