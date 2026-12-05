# -*- coding: utf-8 -*-
"""ComputeFabric Python Export: train_penguins_sns.py"""
# Exported: 2026-12-03T04:43:30.000Z
# Cluster Workers: worker-2core [id=worker-2core-k0icy6, cores=2, ram=2GB, maxConcurrent=2]; worker-4core [id=worker-4core-3r57o7, cores=4, ram=3GB, maxConcurrent=4]

# %% [markdown] [cell 1 | id=cell-1]
# Cell Configuration: type=markdown
# cf:config {"index":1,"id":"cell-1","type":"markdown"}
# # Penguin Species Classifier (Seaborn `penguins` Dataset)
# This notebook loads the built-in `seaborn` **penguins** dataset, preprocesses features on `worker-2core` (2 cores), compares model hyperparameters across the cluster with `cf.map()`, and trains + evaluates the final classifier on `worker-4core` (4 cores).

# %% [cell 2 | id=cell-2 | type=code]
# Cell Configuration: target=current | label="Local Kernel"
# cf:config {"index":2,"id":"cell-2","type":"code","target":"current","targetLabel":"Local Kernel"}
import seaborn as sns

if "cf" in globals():
    print("Connected workers:")
    for w in cf.cluster_info():
        print(f"  - {w['nodeName']} ({w['nodeId']}): {w['cores']} cores, {w['ramFreeGB']}/{w['ramTotalGB']} GB RAM free")

penguins_df = sns.load_dataset("penguins").dropna().reset_index(drop=True)
print(f"\nLoaded seaborn 'penguins' dataset: {penguins_df.shape[0]} rows x {penguins_df.shape[1]} cols")
print("Species counts:\n", penguins_df["species"].value_counts().to_dict())

# %% [cell 3 | id=cell-3 | type=code]
# Cell Configuration: target=worker-2core-k0icy6 | label="Worker: worker-2core (worker-2core-k0icy6)" | cores=2 | ram=2GB | maxConcurrent=2
# cf:config {"index":3,"id":"cell-3","type":"code","target":"worker-2core-k0icy6","targetLabel":"Worker: worker-2core (worker-2core-k0icy6)","worker":{"nodeId":"worker-2core-k0icy6","nodeName":"worker-2core","cores":2,"ramTotalGB":2,"maxConcurrent":2}}
import os
import pandas as pd
from sklearn.model_selection import train_test_split

print(f"Preprocessing on node: {os.getenv('CF_NODE_NAME', 'local')}")

X_raw = penguins_df.drop(columns=["species"])
X_encoded = pd.get_dummies(X_raw, columns=["island", "sex"], drop_first=False, dtype=float)
feature_names = list(X_encoded.columns)

class_names = sorted(penguins_df["species"].unique().tolist())
species_to_idx = {name: idx for idx, name in enumerate(class_names)}
y_encoded = penguins_df["species"].map(species_to_idx).to_numpy()

X_train, X_test, y_train, y_test = train_test_split(
    X_encoded.to_numpy(),
    y_encoded,
    test_size=0.2,
    random_state=42,
    stratify=y_encoded,
)

print(f"Train shape: {X_train.shape} | Test shape: {X_test.shape}")
print(f"Classes: {class_names}")

# %% [cell 4 | id=cell-4 | type=code]
# Cell Configuration: target=auto | label="Auto (Cluster)"
# cf:config {"index":4,"id":"cell-4","type":"code","target":"auto","targetLabel":"Auto (Cluster)"}
import os

print(f"Dispatching hyperparameter search from: {os.getenv('CF_NODE_NAME', 'local')}")

trials = [
    {"n_estimators": n_est, "max_depth": depth, "X_train": X_train, "y_train": y_train}
    for n_est in [50, 100, 200]
    for depth in [3, 6, None]
]

def evaluate_rf(cfg):
    import os
    import time
    import numpy as np
    from sklearn.ensemble import RandomForestClassifier
    from sklearn.model_selection import StratifiedKFold, cross_val_score

    t0 = time.perf_counter()
    clf = RandomForestClassifier(
        n_estimators=cfg["n_estimators"],
        max_depth=cfg["max_depth"],
        n_jobs=-1,
        random_state=42,
    )
    cv = StratifiedKFold(n_splits=5, shuffle=True, random_state=42)
    scores = cross_val_score(clf, cfg["X_train"], cfg["y_train"], cv=cv, scoring="accuracy")
    return {
        "node": os.getenv("CF_NODE_NAME", "local"),
        "n_estimators": cfg["n_estimators"],
        "max_depth": cfg["max_depth"],
        "cv_acc": float(np.mean(scores)),
        "elapsed_s": round(time.perf_counter() - t0, 3),
    }

if "cf" in globals():
    trial_results = cf.map(evaluate_rf, trials, chunk_size=2)
else:
    trial_results = [evaluate_rf(t) for t in trials]

for r in trial_results:
    print(f"  [{r['node']}] n_estimators={r['n_estimators']:3d}, max_depth={str(r['max_depth']):4s} -> CV acc={r['cv_acc']:.4f} ({r['elapsed_s']}s)")

best_trial = max(trial_results, key=lambda r: r["cv_acc"])
best_params = {"n_estimators": best_trial["n_estimators"], "max_depth": best_trial["max_depth"]}
print(f"\nBest hyperparameters: {best_params} (CV accuracy={best_trial['cv_acc']:.4f})")

# %% [cell 5 | id=cell-5 | type=code]
# Cell Configuration: target=worker-4core-3r57o7 | label="Worker: worker-4core (worker-4core-3r57o7)" | cores=4 | ram=3GB | maxConcurrent=4
# cf:config {"index":5,"id":"cell-5","type":"code","target":"worker-4core-3r57o7","targetLabel":"Worker: worker-4core (worker-4core-3r57o7)","worker":{"nodeId":"worker-4core-3r57o7","nodeName":"worker-4core","cores":4,"ramTotalGB":3,"maxConcurrent":4}}
import os
import time
import matplotlib.pyplot as plt
import seaborn as sns
from sklearn.ensemble import RandomForestClassifier
from sklearn.metrics import accuracy_score, classification_report, confusion_matrix

t0 = time.perf_counter()
model = RandomForestClassifier(
    n_estimators=best_params["n_estimators"],
    max_depth=best_params["max_depth"],
    n_jobs=-1,
    random_state=42,
)
model.fit(X_train, y_train)
fit_s = round(time.perf_counter() - t0, 3)

preds = model.predict(X_test)
test_acc = accuracy_score(y_test, preds)

print(f"Final model trained on: {os.getenv('CF_NODE_NAME', 'local')} in {fit_s}s")
print(f"Test Accuracy: {test_acc:.4f}\n")
print(classification_report(y_test, preds, target_names=class_names))

fig, axes = plt.subplots(1, 2, figsize=(11, 4))
cm = confusion_matrix(y_test, preds)
sns.heatmap(cm, annot=True, fmt="d", cmap="Blues", xticklabels=class_names, yticklabels=class_names, ax=axes[0])
axes[0].set_title(f"Confusion Matrix (Acc={test_acc:.3f})")
axes[0].set_xlabel("Predicted")
axes[0].set_ylabel("Actual")

importances = model.feature_importances_
order = sorted(range(len(importances)), key=lambda i: importances[i], reverse=True)[:8]
sns.barplot(x=[importances[i] for i in order], y=[feature_names[i] for i in order], ax=axes[1])
axes[1].set_title("Top Feature Importances")
axes[1].set_xlabel("Importance")
plt.tight_layout()
plt.show()
