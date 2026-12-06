"""Build deterministic trips from mapped road intersections and camp junctions."""
from collections import defaultdict
from heapq import heappop, heappush
from math import dist

import numpy as np


def road_links(roads):
    """Split source segments at their mapped crossings, preserving source IDs."""
    endpoints, sources = [], []
    for source, part in roads:
        for a, b in zip(part, part[1:]):
            if a != b:
                endpoints.append((a, b))
                sources.append(source)
    start, end = np.array(endpoints).transpose(1, 0, 2)
    delta = end - start
    cuts = [{0.0, 1.0} for _ in endpoints]
    for i, a in enumerate(start):
        difference = start[i + 1:] - a
        other = delta[i + 1:]
        denom = delta[i, 0] * other[:, 1] - delta[i, 1] * other[:, 0]
        cross_i = difference[:, 0] * delta[i, 1] - difference[:, 1] * delta[i, 0]
        cross_other = difference[:, 0] * other[:, 1] - difference[:, 1] * other[:, 0]
        nonparallel = np.abs(denom) > 1e-8
        t = np.divide(cross_other, denom, out=np.full_like(denom, np.inf), where=nonparallel)
        u = np.divide(cross_i, denom, out=np.full_like(denom, np.inf), where=nonparallel)
        hit = (t >= -1e-9) & (t <= 1 + 1e-9) & (u >= -1e-9) & (u <= 1 + 1e-9)
        for j in np.flatnonzero(hit):
            cuts[i].add(float(np.clip(t[j], 0, 1)))
            cuts[i + j + 1].add(float(np.clip(u[j], 0, 1)))
    for i, stations in enumerate(cuts):
        nodes = [tuple(np.round(start[i] + delta[i] * parameter, 2)) for parameter in sorted(stations)]
        for a, b in zip(nodes, nodes[1:]):
            if a != b:
                yield sources[i], a, b


def add_link(graph, a, b):
    length = dist(a, b)
    if length:
        graph[a][b] = length
        graph[b][a] = length


def components(graph):
    labels = {}
    for node in graph:
        if node in labels:
            continue
        group = len(labels)
        labels[node] = group
        queue = [node]
        for point in queue:
            for neighbor in graph[point]:
                if neighbor not in labels:
                    labels[neighbor] = group
                    queue.append(neighbor)
    return labels


def shortest_paths(graph, start, avoided=frozenset()):
    # Keep the approach direction in the search state. Two connected links can
    # still form an impractical hairpin at a digitized road bend.
    root = (start, start)
    queue = [(0.0, root)]
    state_cost = {root: 0.0}
    costs, best, parents = {}, {}, {}
    while queue:
        cost, state = heappop(queue)
        if cost != state_cost[state]:
            continue
        prev, a = state
        if a not in costs:
            costs[a], best[a] = cost, state
        for b, length in graph[a].items():
            if (a, b) in avoided:
                continue
            turn_cost = 0
            if state != root:
                dot = ((a[0] - prev[0]) * (b[0] - a[0]) + (a[1] - prev[1]) * (b[1] - a[1]))
                cosine = dot / (graph[a][prev] * length)
                if cosine < -0.91:
                    continue
                turn_cost = 22 * (1 - cosine) ** 2
            candidate = cost + length + turn_cost
            next_state = (a,b)
            if candidate < state_cost.get(next_state, float("inf")):
                state_cost[next_state] = candidate
                parents[next_state] = state
                heappush(queue, (candidate, next_state))
    return costs, (best,parents)


def trace(previous, end):
    best, parents = previous
    state = best[end]
    result = [end]
    while state in parents:
        state = parents[state]
        result.append(state[1])
    return result[::-1]


class RoadNetwork:
    def __init__(self, roads, origin):
        self.links = list(road_links(roads))
        self.graph = defaultdict(dict)
        for _, a, b in self.links:
            add_link(self.graph, a, b)
        self.labels = components(self.graph)
        self.intersections = sorted(node for node, neighbors in self.graph.items() if len(neighbors) >= 3)
        self.origin = origin
        self.destinations = defaultdict(list)
        for point in self.intersections:
            self.destinations[self.labels[point]].append(point)
        self.spans = {}
        bounds = defaultdict(list)
        for node, group in self.labels.items():
            self.spans.setdefault(group, set()).add(self.square(node))
            bounds[group].append(node)
        self.long_links = {group for group, points in bounds.items()
                           if np.ptp(points, axis=0).max() >= 1000}

    def square(self, node):
        return (int((self.origin["E0"] + node[0]) // 1000),
                int((self.origin["N_top"] - node[1]) // 1000))

    def install_junctions(self, camps):
        """Split a mapped link at each driveway without moving its road location."""
        by_link = defaultdict(list)
        for camp in camps:
            a, b = camp["edge"]
            by_link[tuple(sorted((a,b)))].append(tuple(camp["junction"]))
        for (a, b), nodes in by_link.items():
            del self.graph[a][b]
            del self.graph[b][a]
            ordered = [a, *sorted(set(nodes), key=lambda node: dist(a,node)), b]
            for left, right in zip(ordered, ordered[1:]):
                add_link(self.graph, left, right)
                self.labels[right] = self.labels[a]

    def road_trips(self, count):
        candidates = []
        for start in self.intersections:
            costs, previous = shortest_paths(self.graph, start)
            nearest = sorted((costs[end], end) for end in self.intersections
                             if end > start and end in costs and 450 <= costs[end] <= 3400
                             and self.square(start) != self.square(end))
            for length, end in nearest:
                candidates.append((length, trace(previous,end)))
        candidates.sort()
        if not candidates:
            raise ValueError("No mapped intersection trips cross a grid square")
        # Take separate departure intersections when a connected circuit exists.
        chosen, fallback, starts = [], [], set()
        for length, route in candidates:
            start, end = route[0], route[-1]
            if start in starts:
                continue
            blocked = {(b, a) for a, b in zip(route, route[1:])}
            back_costs, back_previous = shortest_paths(self.graph, end, blocked)
            if start in back_costs and back_costs[start] <= 2.5 * length:
                chosen.append((False,length,route,trace(back_previous,start)))
                starts.add(start)
            else:
                fallback.append((True,length,route,route[::-1]))
            if len(chosen) >= count:
                break
        chosen.extend(fallback[:count-len(chosen)])
        return [chosen[i % len(chosen)] for i in range(count)]

    def service_trip(self, source, camps):
        start = tuple(source["junction"])
        costs, previous = shortest_paths(self.graph, start)
        connected = [camp for camp in camps if camp is not source and tuple(camp["junction"]) in costs]
        if connected:
            target = min(connected, key=lambda camp: costs[tuple(camp["junction"])])
            nodes = trace(previous, tuple(target["junction"]))
            return nodes, target
        targets = [node for node in self.destinations[self.labels[start]]
                   if node in costs and self.square(node) != self.square(start) and costs[node] >= 400]
        if not targets:
            raise ValueError(f"No destination across the grid from the camp junction at {start}")
        return trace(previous, min(targets, key=costs.get)), None
