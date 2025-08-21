// MV3 service worker 
chrome.runtime.onInstalled.addListener(() => {
  // Default settings
  chrome.storage.sync.set({
    mode: "auto",                   // auto | streaming | chunked
    timestampIntervalSec: 10,
    backendURL: "http://localhost:8080",
    deepgramKey: "",
    micEnabled: false
  });
});

// Open sidepanel when clicking the action icon
chrome.action.onClicked.addListener(async (tab) => {
  await chrome.sidePanel.open({ tabId: tab.id });
  await chrome.sidePanel.setOptions({ tabId: tab.id, path: "sidepanel/sidepanel.html" });
});

// For sidepanel-to-sw messaging if you later need tab info, etc.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "GET_ACTIVE_TAB") {
    chrome.tabs.query({active: true, currentWindow: true}, (tabs) => {
      sendResponse({tabId: tabs[0]?.id, title: tabs[0]?.title || ""});
    });
    return true; // keeping channel open
  }
});
