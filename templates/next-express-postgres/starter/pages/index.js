import { useEffect, useState } from "react";

export default function Home() {
  const [message, setMessage] = useState("Loading API...");

  useEffect(() => {
    fetch("http://127.0.0.1:3001/api/health")
      .then((response) => response.json())
      .then((body) => setMessage(body.message))
      .catch(() => setMessage("API unavailable"));
  }, []);

  return (
    <main style={{ fontFamily: "Georgia, serif", padding: "3rem" }}>
      <h1>Next + Express + Postgres</h1>
      <p>{message}</p>
    </main>
  );
}
