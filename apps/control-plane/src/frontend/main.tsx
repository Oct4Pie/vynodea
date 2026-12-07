// SPDX-License-Identifier: Apache-2.0
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./index.css";
import "./styles.css";

// The dashboard routes on the hash; /admin is kept as a shareable alias.
if (window.location.pathname === "/admin") window.history.replaceState(null, "", "/#/admin");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
