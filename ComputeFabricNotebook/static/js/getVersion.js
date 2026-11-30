const versionContainer = document.getElementById("pyText");

document.addEventListener("DOMContentLoaded", async () => {
    try {
        const response = await fetch('/get_version');

        if (response.ok) {
            const data = await response.json();
            versionContainer.textContent = `Python ${data.version}`;
        } else {
            versionContainer.textContent = 'Cannot get version';
        }
    } catch (err) {
        console.error(err);
        versionContainer.textContent = 'Error fetching version';
    }
});
