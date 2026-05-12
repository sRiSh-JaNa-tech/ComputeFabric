# ComputeFabric Notebook

The central command center and primary UI for the ComputeFabric ecosystem.

## 🚀 Overview
A Flask-based web application that provides a familiar notebook-style interface for writing and executing Python code. It orchestrates local and remote execution by communicating with the `CommServer`.

## 🛠️ Features
- **Modern UI**: Dark-themed, glassmorphic design built with Tailwind CSS.
- **Dynamic Execution**: Switch execution targets (local or remote agents) on a per-cell basis.
- **Rich Media Support**: Integrated support for Matplotlib, Seaborn, and other data visualization libraries.
- **Import Broadcasting**: Automatically syncs imports across the entire computing swarm.
- **Global State Sync**: Uses the `CommServer` to persist and sync variables across nodes.

## 📥 Installation
1. Install dependencies:
   ```bash
   pip install -r requirements.txt
   ```
2. Start the notebook:
   ```bash
   python main.py
   ```
3. Open `http://localhost:8000` in your browser.

## ⌨️ Shortcuts
- `Shift + Enter`: Execute Cell
- `Ctrl + .`: Next Agent
- `Ctrl + ,`: Previous Agent
- `Ctrl + S`: Save Notebook State
