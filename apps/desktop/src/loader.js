// The app calls this through eval when the dashboard server could not start.
window.showError = (title, detail) => {
  const card = document.getElementById("card");
  card.removeAttribute("aria-busy");
  card.classList.add("failed");
  document.getElementById("status").textContent = title;
  const pre = document.getElementById("detail");
  pre.textContent = detail || "";
  pre.hidden = !detail;
};
