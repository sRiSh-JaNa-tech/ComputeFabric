# <p align="center"><img src="ComputeFabricNotebook/static/images/computefabric.png" width="100" height="100" alt="ComputeFabric Logo"><br>ComputeFabric</p>

<p align="center">
  <strong>The Distributed Agentic Computing Swarm</strong><br>
  <em>Offload heavy Python workloads from your local machine to a swarm of remote agents with real-time streaming and synchronization.</em>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Python-3.11-blue.svg" alt="Python 3.11">
  <img src="https://img.shields.io/badge/Node.js-v18+-green.svg" alt="Node.js">
  <img src="https://img.shields.io/badge/Framework-Flask-lightgrey.svg" alt="Flask">
  <img src="https://img.shields.io/badge/Real--time-WebSockets-orange.svg" alt="WebSockets">
  <img src="https://img.shields.io/badge/License-MIT-yellow.svg" alt="License MIT">
</p>

---

## 📖 Table of Contents
- [Overview](#-overview)
- [Core Features](#-core-features)
- [System Architecture](#-system-architecture)
- [Installation & Setup](#-installation--setup)
- [Keyboard Shortcuts](#-keyboard-shortcuts)
- [Technology Stack](#-technology-stack)
- [License](#-license)

---

## 🌟 Overview

**ComputeFabric** is a high-performance, distributed computing platform designed to transform a standard notebook interface into a command center for a "swarm" of remote processors. Whether you are fine-tuning LLMs, processing massive datasets, or running complex simulations, ComputeFabric allows you to offload resource-intensive tasks to specialized **ComputeAgents** across your network with zero friction.

Unlike traditional remote kernels, ComputeFabric focuses on an **agentic experience**: real-time output streaming, global variable synchronization, and interactive input support that makes remote execution feel local.

## 🚀 Core Features

-   **🛸 Distributed Swarm Architecture**: Connect multiple remote machines and execute code on them as if they were local kernels.
-   **⚡ Live Output Streaming**: Real-time feedback via WebSockets. Standard output (`stdout`) and error (`stderr`) are streamed back to your notebook as they happen.
-   **⌨️ Interactive Input**: Full support for Python's `input()` function. Remote agents prompt the notebook UI for user input seamlessly.
-   **📊 Hardware Dashboard**: A live monitor showing the CPU, RAM, OS, and storage specs of every connected agent in the swarm.
-   **🔄 Global Variable Sync**: Automatically synchronize variables and imports across all nodes using a Redis-backed communication hub.
-   **🎨 Premium UI/UX**: A glassmorphic, dark-themed notebook interface built for modern developers, featuring integrated Matplotlib support with auto-styling.
-   **🛑 One-Click Interruption**: Instantly halt runaway processes on any remote agent directly from the toolbar.

## 🏗️ System Architecture

ComputeFabric is built on a robust distributed architecture:

1.  **ComputeFabric Notebook (The Command Center)**: A Flask-based web application serving as the primary user interface. It manages the notebook state, local execution, and task orchestration.
2.  **CommServer (The Communication Hub)**: A Node.js/TypeScript relay server that handles WebSocket registrations, broadcasts global imports, and routes execution data between the notebook and agents.
3.  **RE Server (The Registry)**: A discovery service that manages server registrations and connection links using Redis, ensuring seamless node identification.
4.  **ComputeAgent (The Workers)**: Lightweight worker nodes that can be deployed on any machine. They connect to the fabric, broadcast hardware specs, and execute code in isolated environments.

## 🛠️ Installation & Setup

### Prerequisites
-   **Python 3.11** (Strictly enforced)
-   **Node.js v18+**
-   **Redis** (Required for Registry and Caching)

### Quick Start (Windows)
The most efficient way to set up the entire ecosystem is using the master orchestrator:

1.  Clone the repository:
    ```bash
    git clone https://github.com/yourusername/ComputeFabric.git
    cd ComputeFabric
    ```
2.  Run the setup script:
    ```powershell
    .\proj_setup.bat
    ```
    *This script handles virtual environment creation, dependency installation, and component building.*

### Component Execution
Once setup is complete, you can start the components:

1.  **Start Services**: Launch `comm_server` and `re_server`.
2.  **Start Agents**: Run `agent.py` on your worker machines.
3.  **Start Notebook**: Run `main.py` in the `ComputeFabricNotebook` directory.

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| **Shift + Enter** | Run current cell on the selected target |
| **Ctrl + .** | Switch execution target to the **next** agent |
| **Ctrl + ,** | Switch execution target to the **previous** agent |
| **Ctrl + S** | Save the current notebook state (JSON) |

## 🛠️ Technology Stack

-   **Frontend**: HTML5, Vanilla JS, Tailwind CSS, CodeMirror
-   **Backend**: Python (Flask, ast), Node.js (Express, TypeScript)
-   **Database/Cache**: Redis
-   **Real-time**: WebSockets (Socket.io, websocket-client)
-   **Compute Libs**: Pandas, NumPy, Scikit-learn, TensorFlow, XGBoost, CatBoost
-   **System**: psutil, py-cpuinfo, speedtest-cli

<p align="center">Built for the Distributed Computing Community</p>
