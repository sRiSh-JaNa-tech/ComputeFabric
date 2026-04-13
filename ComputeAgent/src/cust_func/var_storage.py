import pickle
import os
import threading

def save_kernel_state(variables, filename=None, agent_id="unknown_agent"):
    if filename is None:
        # Construct path relative to this script's location
        script_dir = os.path.dirname(os.path.abspath(__file__))
        filename = os.path.join(script_dir, '..', 'storage', 'variables.pkl')

    payload = {
        "__agent_id__": agent_id,
        "data": variables
    }

    with open(filename, 'wb') as f:
        pickle.dump(payload, f)
        

def load_kernel_state(filename=None):
    if filename is None:
        # Construct path relative to this script's location
        script_dir = os.path.dirname(os.path.abspath(__file__))
        filename = os.path.join(script_dir, '..', 'storage', 'variables.pkl')
    
    try:
        with open(filename, 'rb') as f:
            payload = pickle.load(f)
            variables = payload.get("data", {})
        return variables
    except (EOFError, pickle.UnpicklingError):
        variables = {}
        return variables

def clear_kernel_state(filename=None):
    """Clear the kernel state file by deleting it."""
    if filename is None:
        # Construct path relative to this script's location
        script_dir = os.path.dirname(os.path.abspath(__file__))
        filename = os.path.join(script_dir, '..', 'storage', 'variables.pkl')
    
    try:
        if os.path.exists(filename):
            os.remove(filename)
            print(f"Cleared kernel state file: {filename}")
        else:
            print(f"Kernel state file not found: {filename}")
    except Exception as e:
        print(f"Error clearing kernel state file: {e}")

def schedule_kernel_cleanup(delay_seconds=86400):  # Default 1 day = 86400 seconds
    """Schedule automatic cleanup of kernel state after specified delay."""
    def cleanup_task():
        clear_kernel_state()
        # Reschedule for next day
        schedule_kernel_cleanup(delay_seconds)
    
    timer = threading.Timer(delay_seconds, cleanup_task)
    timer.daemon = True  # Allow program to exit even if timer is running
    timer.start()
    print(f"Scheduled kernel cleanup in {delay_seconds} seconds")

