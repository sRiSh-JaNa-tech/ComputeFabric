# ComputeAgent

The distributed worker node for the ComputeFabric ecosystem.

## 🚀 Overview
ComputeAgent is a lightweight Python service that runs on any machine you wish to contribute to the computing swarm. It connects to the `CommServer`, broadcasts its hardware capabilities, and waits for code execution tasks from the `ComputeFabric Notebook`.

## 🛠️ Features
- **Streaming Output**: Uses a custom `StreamingCapture` system to pipe real-time logs back to the master node.
- **Hardware Telemetry**: Automatically reports CPU (model, cores), RAM (total, available), and storage metrics.
- **Thread-Safe Execution**: Runs tasks in isolated threads with dedicated global scopes.
- **Interactive Prompts**: Supports remote user input requests.

## 📥 Installation
1. Ensure you have Python 3.11 installed.
2. Install dependencies:
   ```bash
   pip install -r requirements.txt
   ```
3. Configure the `CommServer` URL in `src/agent.py`.
4. Run the agent:
   ```bash
   python src/agent.py
   ```

## 🏗️ Architecture
The agent uses a combination of `websocket-client` for real-time communication and `psutil` for resource monitoring. It implements a robust signal handling system for graceful shutdowns and task interruptions.