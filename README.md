# ComputeFabric: Distributed Agentic Computing Swarm

ComputeFabric is a powerful, distributed computing platform designed to offload heavy Jupyter-style workloads from a local environment to a cluster of specialized "ComputeAgents". It transforms a standard notebook interface into a command center for a swarm of remote processors, enabling seamless execution of resource-intensive tasks like LLM fine-tuning, large-scale data processing, or complex simulations across multiple machines.

## 🚀 Key Features

*   **Distributed Swarm Architecture**: Connect multiple remote agents to a central `CommServer` and execute code on them as if they were local kernels.
*   **Live Output Streaming**: Experience zero-latency feedback. Standard output (stdout) and error (stderr) from remote agents are streamed back to your notebook in real-time via WebSockets.
*   **Jupyter-Style Interactive Input**: Full support for Python's `input()` function. When an agent (local or remote) requests input, a clean inline text box appears inside the notebook cell, just like in Jupyter.
*   **Remote Task Interruption**: Stop long-running or runaway remote processes instantly using the UI-integrated "Stop" mechanism.
*   **Real-Time Hardware Monitoring**: View a live dashboard of all connected agents, including their CPU specifications, RAM availability, OS details, and storage capacity.
*   **Smart Shortcuts**: Use `Ctrl + .` (Next) and `Ctrl + ,` (Previous) to rapidly cycle between execution targets for any cell.
*   **Rich Visualizations**: Integrated Matplotlib support. Plots are automatically captured, styled for a premium dark-theme aesthetic, and rendered inline.

## 🏗️ System Architecture

The project is composed of three core components:

1.  **ComputeFabric Notebook**: A Flask-based web application that serves as the primary user interface. It handles cell management, local execution, and UI-side WebSocket integration for live updates.
2.  **CommServer**: The high-performance relay server (Node.js/TypeScript) that manages the "Swarm". It handles agent registration, broadcasts global imports across the cluster, and routes task execution results and logs.
3.  **ComputeAgent**: The worker node that lives on any machine in your network. It connects to the `CommServer`, broadcasts its hardware specs, and executes code within an isolated, thread-safe environment using a robust `StreamingCapture` system.

## 🛠️ Installation & Setup

### 1. Central CommServer
The backbone of the communication.
```bash
cd comm_server
npm install
npm start
```

### 2. ComputeAgent
Run this on any machine you want to use for computation.
```bash
cd ComputeAgent
pip install -r requirements.txt
python src/agent.py
```

### 3. ComputeFabric Notebook
The main UI for interacting with the fabric.
```bash
cd ComputeFabricNotebook
pip install -r requirements.txt
python main.py
```

## ⌨️ Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| **Shift + Enter** | Run current cell on the selected agent |
| **Ctrl + .** | Switch current cell to the **next** available agent |
| **Ctrl + ,** | Switch current cell to the **previous** available agent |
| **Ctrl + S** | Save the current notebook state (JSON) |

## 🛡️ License
This project is built for the "Advanced Agentic Coding" research at Google DeepMind.
