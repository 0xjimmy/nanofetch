import { trackSections } from "@/sections";

// Position the rail before the browser takes the incoming page snapshot.
// This entry also runs during prerender without starting any data requests.
trackSections();
