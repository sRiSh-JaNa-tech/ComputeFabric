import pickle
import os
import time
import requests

def get_state(nodeid: str = "current"):
    if nodeid == "current":
        return {}
    
    try:
        resp = requests.get(f"http://localhost:5380/get_kernel_state?nodeId={nodeid}")
        resp.raise_for_status()
        return resp.json()
    except Exception as e:
        print(f"Failed to fetch kernel state for node {nodeid}: {e}")
        return {}