import React from "react";
import ReactDOM from "react-dom/client";

function App() {
  return (
    <main style={{ fontFamily: "Trebuchet MS, sans-serif", padding: "3rem" }}>
      <h1>Vite + FastAPI + Postgres</h1>
      <p>Frontend ready on port 5173.</p>
    </main>
  );
}

ReactDOM.createRoot(document.getElementById("root")).render(<App />);
