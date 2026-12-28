async function openPilot() {
  const url = chrome.runtime.getURL("pilot.html");
  const [opened] = await chrome.tabs.query({ url });
  if (opened) await chrome.tabs.update(opened.id, { active: true });
  else await chrome.tabs.create({ url });
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install") void openPilot();
});
chrome.action.onClicked.addListener(openPilot);
